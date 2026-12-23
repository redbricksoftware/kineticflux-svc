// svc/test/platform-impersonation-permission.e2e-spec.ts
/**
 * Platform impersonation e2e — PLATFORM_IMPERSONATE permission split
 *
 * Verifies that POST /platform/impersonate is gated by the new
 * PLATFORM_IMPERSONATE permission (subset of PLATFORM_ADMIN):
 *   - Admin without PLATFORM_IMPERSONATE → 403
 *   - Admin with PLATFORM_IMPERSONATE → 201 + session row
 *
 * Both admin users carry PLATFORM_ADMIN (and the DB RoleMembership the
 * PlatformAdminGuard requires); only the JWT-claimed PLATFORM_IMPERSONATE
 * permission differs between them.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';

/** POST /platform/impersonate created-session response (subset asserted here). */
interface ImpersonationSession {
  id: string;
  adminUserId: string;
  targetUserId: string;
  targetOrgId: string;
}

describe('Platform impersonation — permission split (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let seeded: SeededMultiOrg;

  let adminWithImpersonate: BootstrappedUser;
  let adminWithoutImpersonate: BootstrappedUser;
  let target: BootstrappedUser; // org-scoped user we'll try to impersonate
  const membershipsToClean: string[] = [];
  const usersToClean: string[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    seeded = await seedMultiOrg(ds, jwt);

    const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });

    // Admin WITH PLATFORM_IMPERSONATE (+ PLATFORM_ADMIN for guard).
    adminWithImpersonate = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE]);
    const m1 = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: adminWithImpersonate.user.userId,
        organizationId: undefined,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );
    membershipsToClean.push(m1.roleMembershipId);
    usersToClean.push(adminWithImpersonate.user.userId);

    // Admin WITHOUT PLATFORM_IMPERSONATE (but WITH PLATFORM_ADMIN for guard).
    adminWithoutImpersonate = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);
    const m2 = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: adminWithoutImpersonate.user.userId,
        organizationId: undefined,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );
    membershipsToClean.push(m2.roleMembershipId);
    usersToClean.push(adminWithoutImpersonate.user.userId);

    // Target: an org-scoped user in orgs[0]. bootstrapTestUser creates the
    // membership row too, which our PlatformImpersonationService.start() checks.
    target = await bootstrapTestUser(ds, seeded.orgs[0].organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
    membershipsToClean.push(target.roleMembershipId);
    usersToClean.push(target.user.userId);
  });

  afterAll(async () => {
    // Best-effort clean of any sessions our tests created.
    if (adminWithImpersonate?.user?.userId) {
      await ds.query(`DELETE FROM impersonation_elevations WHERE "sessionId" IN (SELECT id FROM impersonation_sessions WHERE "adminUserId" = $1)`, [adminWithImpersonate.user.userId]);
      await ds.query(`DELETE FROM impersonation_sessions WHERE "adminUserId" = $1`, [adminWithImpersonate.user.userId]);
    }
    // platform_audit_logs FK is nullable (no FK), so its rows can be left or cleaned via separate sweep.
    await ds.query(`DELETE FROM platform_audit_logs WHERE "actorUserId" IN (${usersToClean.map((_, i) => `$${i + 1}`).join(',')})`, usersToClean).catch(() => undefined);
    await Promise.all(membershipsToClean.map((id) => ds.getRepository(RoleMembership).delete({ roleMembershipId: id })));
    await Promise.all(usersToClean.map((id) => ds.getRepository(User).delete({ userId: id })));
    await seeded.cleanup();
    await app.close();
  });

  it('403s when admin lacks PLATFORM_IMPERSONATE', async () => {
    await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${adminWithoutImpersonate.accessToken}`)
      .send({
        targetUserId: target.user.userId,
        targetOrgId: seeded.orgs[0].organizationId,
        reason: 'should be rejected by permission gate',
      })
      .expect(403);
  });

  it('201s when admin has PLATFORM_IMPERSONATE', async () => {
    const res = await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${adminWithImpersonate.accessToken}`)
      .send({
        targetUserId: target.user.userId,
        targetOrgId: seeded.orgs[0].organizationId,
        reason: 'investigating SUP-1234 (e2e permission test)',
      })
      .expect(201);
    const session = jsonBody<ImpersonationSession>(res);
    expect(session.id).toBeDefined();
    expect(session.adminUserId).toBe(adminWithImpersonate.user.userId);
    expect(session.targetUserId).toBe(target.user.userId);
    expect(session.targetOrgId).toBe(seeded.orgs[0].organizationId);
  });

  // Staff own the organization here, so that their own rights would allow all of it.
  it('manages members with the rights of the target, not with those of staff (svc-1003-02)', async () => {
    const orgId = seeded.orgs[0].organizationId;
    const [owner, member] = [await bootstrapTestUser(ds, orgId, jwt, [], RoleENUM.OWNER), await bootstrapTestUser(ds, orgId, jwt, [], RoleENUM.MEMBER)];
    const { roleId } = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.OWNER } });
    const outsider = await bootstrapTestUser(ds, seeded.orgs[1].organizationId, jwt, [], RoleENUM.MEMBER);
    const own = await ds.getRepository(RoleMembership).save(ds.getRepository(RoleMembership).create({ userId: adminWithImpersonate.user.userId, organizationId: orgId, roleId, isActive: true }));
    membershipsToClean.push(outsider.roleMembershipId, owner.roleMembershipId, member.roleMembershipId, own.roleMembershipId);
    usersToClean.push(outsider.user.userId, owner.user.userId, member.user.userId);

    const staff = { Authorization: `Bearer ${adminWithImpersonate.accessToken}`, 'X-Impersonation-Elevate': '1', 'X-Impersonation-Reason': Buffer.from('changes a role for ticket SUP-9004').toString('base64') };
    const actAs = async (targetUserId: string): Promise<void> => {
      await ds.query(`UPDATE impersonation_sessions SET "endedAt" = now() WHERE "adminUserId" = $1 AND "endedAt" IS NULL`, [adminWithImpersonate.user.userId]);
      await request(httpServer(app)).post('/platform/impersonate').set(staff).send({ targetUserId, targetOrgId: orgId, reason: 'membership e2e (SUP-9004)' }).expect(201);
    };
    const promote = (id: string, roleENUM: RoleENUM) => request(httpServer(app)).patch(`/organizations/${orgId}/memberships/${id}`).set(staff).send({ roleENUM });

    await actAs(target.user.userId); // an ADMIN
    await promote(member.roleMembershipId, RoleENUM.OWNER).expect(403);
    await request(httpServer(app)).delete(`/organizations/${orgId}/memberships/${owner.roleMembershipId}`).set(staff).expect(403);

    await actAs(owner.user.userId);
    await promote(member.roleMembershipId, RoleENUM.OWNER).expect(200);
    await promote(own.roleMembershipId, RoleENUM.ADMIN).expect(403);
    await ds.getRepository(RoleMembership).delete({ roleMembershipId: own.roleMembershipId });
    const add = (userId: string) => request(httpServer(app)).post(`/organizations/${orgId}/memberships`).set(staff).send({ userId, roleENUM: RoleENUM.OWNER });
    await add(adminWithImpersonate.user.userId.toUpperCase()).expect(403);
    await add(adminWithoutImpersonate.user.userId).expect(403); // also staff
    await actAs(target.user.userId);
    await add(outsider.user.userId).expect(403);
    await actAs(owner.user.userId);
    await add(outsider.user.userId).expect(201);
  });
});
