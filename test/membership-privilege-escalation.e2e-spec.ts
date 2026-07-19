import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, PlatformAuditLog, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, bootstrapPlatformUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';

/**
 * SVC-SEC-002 — a PLATFORM_ADMIN/SUPER_ADMIN (null-org MEMBERSHIP_MANAGE) must
 * NOT be able to self-grant (or grant a colluding account) an org ADMIN/OWNER
 * membership cross-org — that would materialise a real org-scoped MANAGE_ORG_VAULT
 * grant, defeating the vault cryptographic-isolation exclusion. The block lives in
 * MembershipService.create()/update(); a blocked attempt writes a
 * `membership.grant_blocked` PlatformAuditLog row.
 *
 * Both directions are proven: platform-derived callers are BLOCKED from
 * ADMIN/OWNER but NOT over-blocked from MEMBER; a GENUINE org ADMIN is unaffected.
 */
describe('Membership privilege-escalation guard — SVC-SEC-002 (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgId: string;
  /** Platform admin: JWT null-org MEMBERSHIP_MANAGE, NO org-scoped membership. */
  let platformAdmin: BootstrappedUser;
  /** Genuine org ADMIN of orgId (org-scoped MEMBERSHIP_MANAGE). */
  let orgAdmin: BootstrappedUser;

  const targetUserIds: string[] = [];
  const createdMembershipIds: string[] = [];

  /** A bare grantee User with no membership in the org. */
  async function makeTargetUser(): Promise<string> {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const u = await ds.getRepository(User).save(
      ds.getRepository(User).create({
        emailOrUserName: `sec002-target-${stamp}@e2e.test`,
        name: `sec002-target-${stamp}`,
        isAccountActive: true,
        tokenVersion: 1,
      }),
    );
    targetUserIds.push(u.userId);
    return u.userId;
  }

  /** Poll for a membership.grant_blocked audit row (write() is async fire-and-forget). */
  async function waitForBlockedAudit(actorUserId: string): Promise<PlatformAuditLog | null> {
    for (let i = 0; i < 25; i++) {
      const row = await ds.getRepository(PlatformAuditLog).findOne({
        where: { action: 'membership.grant_blocked', actorUserId, targetOrgId: orgId },
        order: { createdAt: 'DESC' },
      });
      if (row) return row;
      await new Promise((r) => setTimeout(r, 40));
    }
    return null;
  }

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    const fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;

    // Platform admin — JWT carries organizationId:null MEMBERSHIP_MANAGE (applies
    // to every org) but NO org-scoped RoleMembership row exists → platform-derived.
    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.MEMBERSHIP_MANAGE]);

    // Genuine org ADMIN of orgId (org-scoped MEMBERSHIP_MANAGE membership row).
    orgAdmin = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.ADMIN);
  });

  afterAll(async () => {
    for (const id of createdMembershipIds) {
      await ds
        .getRepository(RoleMembership)
        .delete({ roleMembershipId: id })
        .catch(() => undefined);
    }
    await ds
      .getRepository(PlatformAuditLog)
      .delete({ targetOrgId: orgId })
      .catch(() => undefined);
    await deleteBootstrappedUser(ds, orgAdmin).catch(() => undefined);
    await deleteBootstrappedUser(ds, platformAdmin).catch(() => undefined);
    for (const id of targetUserIds) {
      await ds
        .getRepository(RoleMembership)
        .delete({ userId: id })
        .catch(() => undefined);
      await ds
        .getRepository(User)
        .delete({ userId: id })
        .catch(() => undefined);
    }
    await deleteSeededOrg(ds, orgId);
    await app.close();
  });

  // ── BLOCK direction ─────────────────────────────────────────────────────────

  it('BLOCKS a platform admin self-granting org ADMIN (403) and writes a grant_blocked audit row', async () => {
    await request(httpServer(app)).post(`/organizations/${orgId}/memberships`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ userId: platformAdmin.user.userId, roleENUM: RoleENUM.ADMIN }).expect(403);

    const audit = await waitForBlockedAudit(platformAdmin.user.userId);
    expect(audit).not.toBeNull();
    expect(audit?.targetResourceType).toBe('role_membership');
    expect(audit?.targetResourceId).toBe(platformAdmin.user.userId);
    expect(audit?.metadata).toMatchObject({ attemptedRoleENUM: 'ADMIN', operation: 'create' });
  });

  it('BLOCKS a platform admin granting org OWNER to another account (403)', async () => {
    const target = await makeTargetUser();
    await request(httpServer(app)).post(`/organizations/${orgId}/memberships`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ userId: target, roleENUM: RoleENUM.OWNER }).expect(403);
    // No membership was created for the blocked grant.
    const rows = await ds.getRepository(RoleMembership).find({ where: { userId: target, organizationId: orgId } });
    expect(rows).toHaveLength(0);
  });

  it('BLOCKS a platform admin promoting an existing MEMBER to OWNER via PATCH (403)', async () => {
    // A genuine org admin first adds a plain member.
    const target = await makeTargetUser();
    const created = await request(httpServer(app)).post(`/organizations/${orgId}/memberships`).set('Authorization', `Bearer ${orgAdmin.accessToken}`).send({ userId: target, roleENUM: RoleENUM.MEMBER }).expect(201);
    const membershipId = (created.body as RoleMembership).roleMembershipId;
    createdMembershipIds.push(membershipId);

    // The platform admin cannot escalate that member to OWNER.
    await request(httpServer(app)).patch(`/organizations/${orgId}/memberships/${membershipId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ roleENUM: RoleENUM.OWNER }).expect(403);
  });

  // ── NO over-block direction ──────────────────────────────────────────────────

  it('a GENUINE org ADMIN can still add an ADMIN teammate (201, not over-blocked)', async () => {
    const target = await makeTargetUser();
    const res = await request(httpServer(app)).post(`/organizations/${orgId}/memberships`).set('Authorization', `Bearer ${orgAdmin.accessToken}`).send({ userId: target, roleENUM: RoleENUM.ADMIN }).expect(201);
    createdMembershipIds.push((res.body as RoleMembership).roleMembershipId);
  });

  it('a platform admin can still grant MEMBER — read-only VIEW_ORG_VAULT_STATUS does NOT over-block (201)', async () => {
    const target = await makeTargetUser();
    const res = await request(httpServer(app)).post(`/organizations/${orgId}/memberships`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ userId: target, roleENUM: RoleENUM.MEMBER }).expect(201);
    createdMembershipIds.push((res.body as RoleMembership).roleMembershipId);
  });
});
