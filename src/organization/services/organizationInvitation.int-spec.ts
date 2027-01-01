import { randomUUID } from 'node:crypto';
import { Organization, PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { migrateDatabase } from '../../../test/helpers/migrateDatabase.js';
import type { AuthService } from '../../auth/services/auth.service.js';
import { ENTITIES } from '../../entities.js';
import { CreateOrganizationInvitations1781590000000 } from '../../migrations/1781590000000-CreateOrganizationInvitations.js';
import { buildPgConnection } from '../../shared/config/dbConnection.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { ThrottlerRedisStorage } from '../../shared/throttlerRedisStorage.js';
import { OrganizationInvitation } from '../entities/organizationInvitation.entity.js';
import { MembershipService } from './membership.service.js';
import { OrganizationInvitationService } from './organizationInvitation.service.js';

/**
 * Integration tests against real Postgres (run with ephemeral `kf-ext-w18-pg`).
 * Verifies migration up/down, partial unique index, concurrent double-accept,
 * expired/used/revoked/foreign-email refusals, cross-org isolation, and
 * deadlock-free racing between `accept` and `MembershipService.delete` removing
 * the inviter.
 */
describe('OrganizationInvitationService (real Postgres)', () => {
  const database = `kineticflux_svc_test_org_inv_${randomUUID().slice(0, 8)}`;
  let admin: DataSource;
  let ds: DataSource;
  let mailer: { delivers: boolean; send: jest.Mock; sendTemplate: jest.Mock };
  let lastToken = '';
  let svc: OrganizationInvitationService;
  let membershipSvc: MembershipService;

  let orgA: Organization;
  let orgB: Organization;
  let ownerA: User;
  let ownerB: User;
  let backupOwnerA: User;
  let invitee: User;
  let otherUser: User;

  async function seedBasics() {
    orgA = await ds.getRepository(Organization).save({ name: 'Org A', slug: `org-a-${randomUUID().slice(0, 6)}`, isActive: true });
    orgB = await ds.getRepository(Organization).save({ name: 'Org B', slug: `org-b-${randomUUID().slice(0, 6)}`, isActive: true });
    const ensureRole = async (roleENUM: RoleENUM, perms: PermissionENUM[]): Promise<Role> => {
      let role = await ds.getRepository(Role).findOne({ where: { roleENUM }, relations: { rolePermissions: { permission: true } } });
      if (!role) {
        role = await ds.getRepository(Role).save({ roleENUM, name: roleENUM, description: roleENUM });
      }
      if (!role.rolePermissions?.length) {
        for (const pe of perms) {
          await ds.query(
            `INSERT INTO "permissions" ("permissionENUM", "name", "description")
             VALUES ($1, $2, $3) ON CONFLICT ("permissionENUM") DO NOTHING`,
            [pe, pe, pe],
          );
          await ds.query(
            `INSERT INTO "role_permissions" ("roleId", "permissionId")
             SELECT $1, p."permissionId" FROM "permissions" p WHERE p."permissionENUM" = $2
             ON CONFLICT DO NOTHING`,
            [role.roleId, pe],
          );
        }
        role = await ds.getRepository(Role).findOneOrFail({ where: { roleId: role.roleId }, relations: { rolePermissions: { permission: true } } });
      }
      return role;
    };

    const ownerRole = await ensureRole(RoleENUM.OWNER, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS]);
    await ensureRole(RoleENUM.ADMIN, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS]);
    await ensureRole(RoleENUM.MEMBER, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.VIEW_ORG_VAULT_STATUS]);
    await ensureRole(RoleENUM.VIEWER, [PermissionENUM.ORGANIZATION_READ]);

    const makeUser = (email: string, name: string) => ds.getRepository(User).save({ emailOrUserName: email, name, isAccountActive: true, userVerified: true, mustChangePassword: false, tokenVersion: 0 });
    ownerA = await makeUser('owner-a@example.com', 'Owner A');
    backupOwnerA = await makeUser('owner-a2@example.com', 'Owner A2');
    ownerB = await makeUser('owner-b@example.com', 'Owner B');
    invitee = await makeUser('invitee@example.com', 'Invitee');
    otherUser = await makeUser('other@example.com', 'Other User');

    await ds.getRepository(RoleMembership).save([
      { userId: ownerA.userId, organizationId: orgA.organizationId, roleId: ownerRole.roleId, isActive: true },
      { userId: backupOwnerA.userId, organizationId: orgA.organizationId, roleId: ownerRole.roleId, isActive: true },
      { userId: ownerB.userId, organizationId: orgB.organizationId, roleId: ownerRole.roleId, isActive: true },
    ]);
  }

  beforeAll(async () => {
    const connection = { ...buildPgConnection('primary'), type: 'postgres' as const };
    admin = await new DataSource(connection).initialize();
    await admin.query(`CREATE DATABASE "${database}"`);
    await migrateDatabase({ DB_NAME: database, DB_READ_NAME: database });
    ds = await new DataSource({ ...connection, database, entities: ENTITIES, synchronize: false }).initialize();

    lastToken = '';
    mailer = {
      delivers: true,
      send: jest.fn(() => Promise.resolve()),
      sendTemplate: jest.fn((_to: string, _subj: string, _tpl: string, ctx: Record<string, string>) => {
        lastToken = (ctx.acceptUrl ?? '').split('#token=')[1] ?? '';
        return Promise.resolve();
      }),
    };
    const counts = { increment: jest.fn(() => Promise.resolve({ isBlocked: false })), takeBack: jest.fn(() => Promise.resolve()) };
    const events = { emit: jest.fn(() => true), sendMessage: jest.fn(() => Promise.resolve()) };
    const auth = {
      openSessionForUser: jest.fn((userId: string) =>
        Promise.resolve({
          response: { accessToken: 'tok', user: { userId, emailOrUserName: 'new@example.com', name: 'New', isAccountActive: true, mustChangePassword: false } },
          refreshToken: 'ref',
          refreshMaxAgeMs: 1000,
        }),
      ),
    };

    svc = new OrganizationInvitationService(
      ds,
      ds.getRepository(OrganizationInvitation),
      ds.getRepository(Organization),
      ds.getRepository(Role),
      ds.getRepository(RoleMembership),
      ds.getRepository(User),
      auth as unknown as AuthService,
      mailer,
      counts as unknown as ThrottlerRedisStorage,
      events as unknown as KFEventEmitterV2,
      'https://app.example.test',
    );
    membershipSvc = new MembershipService(ds.getRepository(RoleMembership), ds.getRepository(RoleMembership), ds.getRepository(Organization), ds.getRepository(User), ds.getRepository(User), ds.getRepository(Role), events as unknown as KFEventEmitterV2);
  });

  beforeEach(async () => {
    await ds.query(`DELETE FROM "organization_invitations"`);
    await ds.query(`DELETE FROM "role_memberships"`);
    await ds.query(`DELETE FROM "organizations"`);
    await ds.query(`DELETE FROM "users"`);
    lastToken = '';
    await seedBasics();
  });

  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
    if (!admin?.isInitialized) return;
    await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    await admin.destroy();
  });

  it('enforces one open invite per org/email, allows re-invite after withdraw, and isolates orgs', async () => {
    const inv = await svc.create(orgA.organizationId, { email: 'person@example.com', roleENUM: RoleENUM.MEMBER }, ownerA.userId, ownerA.userId);
    await expect(svc.create(orgA.organizationId, { email: 'PERSON@example.com', roleENUM: RoleENUM.MEMBER }, ownerA.userId, ownerA.userId)).rejects.toMatchObject({ status: 409 });

    // Cross-org isolation: org B cannot list, resend, or withdraw org A's invitation.
    expect((await svc.list(orgB.organizationId, ownerB.userId)).items).toHaveLength(0);
    await expect(svc.resend(orgB.organizationId, inv.invitationId, ownerB.userId, ownerB.userId)).rejects.toMatchObject({ status: 404 });
    await expect(svc.withdraw(orgB.organizationId, inv.invitationId, ownerB.userId, ownerB.userId)).rejects.toMatchObject({ status: 404 });

    await svc.withdraw(orgA.organizationId, inv.invitationId, ownerA.userId, ownerA.userId);
    const second = await svc.create(orgA.organizationId, { email: 'person@example.com', roleENUM: RoleENUM.VIEWER }, ownerA.userId, ownerA.userId);
    expect(second.invitationId).not.toBe(inv.invitationId);
  });

  it('allows only one of two concurrent accept requests to succeed and refuses wrong email / expired tokens', async () => {
    await svc.create(orgA.organizationId, { email: invitee.emailOrUserName, roleENUM: RoleENUM.MEMBER }, ownerA.userId, ownerA.userId);
    const token = lastToken;

    await expect(svc.accept({ token }, otherUser.userId, otherUser.userId)).rejects.toMatchObject({
      status: 403,
      response: { code: 'INVITATION_EMAIL_MISMATCH' },
    });

    const results = await Promise.allSettled([svc.accept({ token }, invitee.userId, invitee.userId), svc.accept({ token }, invitee.userId, invitee.userId)]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);

    const active = await ds.getRepository(RoleMembership).find({ where: { userId: invitee.userId, organizationId: orgA.organizationId, isActive: true } });
    expect(active).toHaveLength(1);

    // Expired token refused
    const exp = await svc.create(orgA.organizationId, { email: 'late@example.com', roleENUM: RoleENUM.MEMBER }, ownerA.userId, ownerA.userId);
    const expToken = lastToken;
    await ds.getRepository(OrganizationInvitation).update({ invitationId: exp.invitationId }, { expiresAt: new Date(Date.now() - 1000) });
    expect(await svc.preview(expToken)).toEqual({ status: 'expired' });
  });

  it('allows only one of two concurrent accept-new requests to create an account', async () => {
    await svc.create(orgA.organizationId, { email: 'brandnew@example.com', roleENUM: RoleENUM.MEMBER }, ownerA.userId, ownerA.userId);
    const token = lastToken;
    const results = await Promise.allSettled([svc.acceptNew({ token, name: 'New One', password: 'correct-horse-battery-staple-92' }), svc.acceptNew({ token, name: 'New Two', password: 'correct-horse-battery-staple-92' })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await ds.getRepository(User).count({ where: { emailOrUserName: 'brandnew@example.com' } })).toBe(1);
  });

  it('serializes accept racing against MembershipService.delete removing the inviter without deadlock', async () => {
    await svc.create(orgA.organizationId, { email: invitee.emailOrUserName, roleENUM: RoleENUM.MEMBER }, ownerA.userId, ownerA.userId);
    const token = lastToken;
    const ownerMembership = await ds.getRepository(RoleMembership).findOneByOrFail({ userId: ownerA.userId, organizationId: orgA.organizationId, isActive: true });

    const [acceptRes, deleteRes] = await Promise.allSettled([svc.accept({ token }, invitee.userId, invitee.userId), membershipSvc.delete(orgA.organizationId, ownerMembership.roleMembershipId, backupOwnerA.userId, backupOwnerA.userId)]);
    expect(deleteRes.status).toBe('fulfilled');
    if (acceptRes.status === 'rejected') {
      expect(acceptRes.reason).toMatchObject({ status: 403, response: { code: 'INVITATION_INVALID' } });
    }
    const memberships = await ds.getRepository(RoleMembership).find({ where: { userId: invitee.userId, organizationId: orgA.organizationId, isActive: true } });
    expect(memberships).toHaveLength(acceptRes.status === 'fulfilled' ? 1 : 0);
  });

  it('runs migration down and back up cleanly', async () => {
    const migration = new CreateOrganizationInvitations1781590000000();
    const runner = ds.createQueryRunner();
    try {
      await migration.down(runner);
      await migration.up(runner);
    } finally {
      await runner.release();
    }
  });
});
