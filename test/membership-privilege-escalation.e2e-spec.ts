import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, In } from 'typeorm';
import request from 'supertest';
import { Permission, PermissionENUM, PlatformAuditLog, Role, RoleENUM, RoleMembership, RolePermission, User } from '@kineticflux/shared-dto';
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

  /**
   * Poll for the membership.grant_blocked audit row of ONE attempt. write() is async
   * fire-and-forget, so the row of an earlier test can still arrive after this one starts.
   */
  async function waitForBlockedAudit(actorUserId: string, attempt: Record<string, unknown>): Promise<PlatformAuditLog | null> {
    for (let i = 0; i < 125; i++) {
      const rows = await ds.getRepository(PlatformAuditLog).find({ where: { action: 'membership.grant_blocked', actorUserId, targetOrgId: orgId } });
      const row = rows.find((r) => Object.entries(attempt).every(([key, value]) => r.metadata?.[key] === value));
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

    const audit = await waitForBlockedAudit(platformAdmin.user.userId, { operation: 'create', attemptedRoleENUM: RoleENUM.ADMIN });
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

  // Reactivating a removed membership gives its role back, so it is a grant too.
  /** A removed membership of `userId` in `organizationId`, as DELETE leaves it. */
  async function makeRemovedMembership(userId: string, roleENUM: RoleENUM, organizationId = orgId): Promise<string> {
    const { roleId } = await ds.getRepository(Role).findOneByOrFail({ roleENUM });
    const repo = ds.getRepository(RoleMembership);
    const { roleMembershipId } = await repo.save(repo.create({ userId, organizationId, roleId, isActive: false, deactivatedAt: new Date() }));
    createdMembershipIds.push(roleMembershipId);
    return roleMembershipId;
  }
  const reactivate = (organizationId: string, membershipId: string, caller: BootstrappedUser) =>
    request(httpServer(app)).patch(`/organizations/${organizationId}/memberships/${membershipId}`).set('Authorization', `Bearer ${caller.accessToken}`).send({ isActive: true });
  const isActive = async (roleMembershipId: string) => (await ds.getRepository(RoleMembership).findOneByOrFail({ roleMembershipId })).isActive;

  it.each([RoleENUM.ADMIN, RoleENUM.OWNER])('BLOCKS a platform admin reactivating their own removed %s membership (403) and audits it', async (role) => {
    const membershipId = await makeRemovedMembership(platformAdmin.user.userId, role);
    await reactivate(orgId, membershipId, platformAdmin).expect(403);
    expect(await isActive(membershipId)).toBe(false);
    expect((await waitForBlockedAudit(platformAdmin.user.userId, { roleMembershipId: membershipId }))?.metadata).toMatchObject({ attemptedRoleENUM: role, operation: 'update' });
  });

  it('BLOCKS a platform admin reactivating the removed ADMIN membership of another account (403)', async () => {
    const membershipId = await makeRemovedMembership(await makeTargetUser(), RoleENUM.ADMIN);
    await reactivate(orgId, membershipId, platformAdmin).expect(403);
    expect(await isActive(membershipId)).toBe(false);
  });

  it('an org ADMIN cannot reactivate a membership of another org, by either URL', async () => {
    const other = await seedOrgAndFlow(ds);
    try {
      const membershipId = await makeRemovedMembership(orgAdmin.user.userId, RoleENUM.ADMIN, other.org.organizationId);
      await reactivate(other.org.organizationId, membershipId, orgAdmin).expect(403);
      await reactivate(orgId, membershipId, orgAdmin).expect(404);
      expect(await isActive(membershipId)).toBe(false);
    } finally {
      await deleteSeededOrg(ds, other.org.organizationId);
    }
  });

  // ── An ADMIN is not an OWNER (svc-073-04) ────────────────────────────────────

  describe('only an owner grants, changes or removes an owner (svc-073-04)', () => {
    const memberships = (method: 'post' | 'patch' | 'delete', by: BootstrappedUser, id = '') =>
      request(httpServer(app))
        [method](`/organizations/${orgId}/memberships${id && `/${id}`}`)
        .set('Authorization', `Bearer ${by.accessToken}`);
    let owner: BootstrappedUser;
    beforeAll(async () => {
      owner = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.OWNER);
    });
    afterAll(() => deleteBootstrappedUser(ds, owner));

    it('an ADMIN can make neither themselves nor another an OWNER, and it is audited', async () => {
      await memberships('patch', orgAdmin, orgAdmin.roleMembershipId).send({ roleENUM: RoleENUM.OWNER }).expect(403);
      await memberships('post', orgAdmin)
        .send({ userId: await makeTargetUser(), roleENUM: RoleENUM.OWNER })
        .expect(403);
      await reactivate(orgId, await makeRemovedMembership(await makeTargetUser(), RoleENUM.OWNER), orgAdmin).expect(403);
      expect(await waitForBlockedAudit(orgAdmin.user.userId, { operation: 'update', attemptedRoleENUM: RoleENUM.OWNER, roleMembershipId: orgAdmin.roleMembershipId })).toMatchObject({
        metadata: { reason: 'beyond_own_permissions', blockedPermissions: [PermissionENUM.ORGANIZATION_DELETE] },
      });
    });

    it.each(['an ADMIN', 'platform staff'])('%s can neither demote nor remove an OWNER', async (who) => {
      const by = who === 'an ADMIN' ? orgAdmin : platformAdmin;
      await memberships('patch', by, owner.roleMembershipId).send({ roleENUM: RoleENUM.MEMBER }).expect(403);
      await memberships('patch', by, owner.roleMembershipId).send({ isActive: false }).expect(403);
      await memberships('delete', by, owner.roleMembershipId).expect(403);
      expect(await ds.getRepository(RoleMembership).findOne({ where: { roleMembershipId: owner.roleMembershipId, organizationId: orgId }, relations: { role: true } })).toMatchObject({ isActive: true, role: { roleENUM: RoleENUM.OWNER } });
      expect(await waitForBlockedAudit(by.user.userId, { operation: 'delete', roleMembershipId: owner.roleMembershipId })).toMatchObject({ metadata: { reason: 'only_an_owner_manages_owners' } });
    });

    it('an OWNER can appoint, demote and remove another OWNER', async () => {
      const created = await memberships('post', owner)
        .send({ userId: await makeTargetUser(), roleENUM: RoleENUM.OWNER })
        .expect(201);
      const id = (created.body as RoleMembership).roleMembershipId;
      await memberships('patch', owner, id).send({ roleENUM: RoleENUM.ADMIN }).expect(200);
      await memberships('patch', owner, id).send({ roleENUM: RoleENUM.OWNER }).expect(200);
      await memberships('delete', owner, id).expect(204);
    });

    it('a role of its own that manages members gives nobody more than it has', async () => {
      const role = await ds.getRepository(Role).save({ name: `sec002-hr-${Date.now()}`, roleENUM: null });
      const permissions = await ds.getRepository(Permission).findBy({ permissionENUM: In([PermissionENUM.MEMBERSHIP_MANAGE, PermissionENUM.FLOW_READ]) });
      await ds.getRepository(RolePermission).insert(permissions.map(({ permissionId }) => ({ role: { roleId: role.roleId }, permission: { permissionId } })));
      const hr = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.ADMIN); // for the token
      await ds.getRepository(RoleMembership).update({ roleMembershipId: hr.roleMembershipId, organizationId: orgId }, { roleId: role.roleId });
      try {
        for (const roleENUM of [RoleENUM.ADMIN, RoleENUM.MEMBER]) {
          const refused = await memberships('post', hr)
            .send({ userId: await makeTargetUser(), roleENUM })
            .expect(403);
          expect(refused.body).toMatchObject({ message: expect.stringContaining('more than your own role') as unknown });
        }
        // The same role again gives nothing new.
        const { roleMembershipId } = await ds.getRepository(RoleMembership).save({ userId: await makeTargetUser(), organizationId: orgId, roleId: role.roleId, isActive: false });
        await reactivate(orgId, roleMembershipId, hr).expect(200);
      } finally {
        await ds.getRepository(RoleMembership).delete({ roleId: role.roleId, organizationId: orgId });
        await deleteBootstrappedUser(ds, hr);
        await ds.getRepository(RolePermission).delete({ role: { roleId: role.roleId } });
        await ds.getRepository(Role).delete({ roleId: role.roleId });
      }
    });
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

  it('a GENUINE org ADMIN can still reactivate a removed ADMIN (200)', async () => {
    const membershipId = await makeRemovedMembership(await makeTargetUser(), RoleENUM.ADMIN);
    await reactivate(orgId, membershipId, orgAdmin).expect(200);
    expect(await ds.getRepository(RoleMembership).findOneByOrFail({ roleMembershipId: membershipId })).toMatchObject({ isActive: true, deactivatedAt: null });
  });

  it.each([{ isActive: null }, { roleENUM: null }, { roleENUM: null, isActive: true }])('answers 400 to %j and changes nothing', async (body) => {
    const membershipId = await makeRemovedMembership(await makeTargetUser(), RoleENUM.MEMBER);
    await request(httpServer(app)).patch(`/organizations/${orgId}/memberships/${membershipId}`).set('Authorization', `Bearer ${orgAdmin.accessToken}`).send(body).expect(400);
    expect(await isActive(membershipId)).toBe(false);
  });

  it('a platform admin can still reactivate a removed MEMBER, and deactivate an ADMIN (200)', async () => {
    const memberId = await makeRemovedMembership(await makeTargetUser(), RoleENUM.MEMBER);
    await reactivate(orgId, memberId, platformAdmin).expect(200);
    expect(await isActive(memberId)).toBe(true);

    const adminId = await makeRemovedMembership(await makeTargetUser(), RoleENUM.ADMIN);
    await reactivate(orgId, adminId, orgAdmin).expect(200);
    await request(httpServer(app)).patch(`/organizations/${orgId}/memberships/${adminId}`).set('Authorization', `Bearer ${platformAdmin.accessToken}`).send({ isActive: false }).expect(200);
  });
});
