// svc/test/platform-impersonation-rbac.e2e-spec.ts
/**
 * Platform impersonation e2e — RBAC propagation
 *
 * Verifies the swap-effective-user behavior end-to-end:
 *  1. Admin POSTs /platform/impersonate → 201
 *  2. GET /platform/impersonate/current returns the session (exempt route, runs as admin)
 *  3. GET /organizations/<effective-orgId>/flows → 200 (acts as impersonated user)
 *  4. GET /organizations/<OTHER-orgId>/flows → 403 (impersonated user not in that org)
 *  5. GET /platform/dashboard → 403 (admin's PLATFORM_ADMIN suppressed during impersonation)
 *  6. POST /platform/impersonate/end → 204
 *  7. GET /platform/dashboard → 200 (admin powers restored)
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, PlatformAuditLog, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';

/** GET /platform/impersonate/current response (subset asserted here). */
interface ImpersonationCurrent {
  session?: { targetUserId?: string; targetOrgId?: string };
}

describe('Platform impersonation — RBAC propagation (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let seeded: SeededMultiOrg;
  let admin: BootstrappedUser;
  let target: BootstrappedUser;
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

    // Admin: PLATFORM_ADMIN + PLATFORM_IMPERSONATE (PLATFORM_ADMIN is required by
    // PlatformDashboardController; PLATFORM_IMPERSONATE gates start/end/current).
    admin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE]);
    const m1 = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: admin.user.userId,
        // Platform-scoped membership — no org. Pass undefined (the entity field
        // is `organizationId?: string`); TypeORM persists it as NULL.
        organizationId: undefined,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );
    membershipsToClean.push(m1.roleMembershipId);
    usersToClean.push(admin.user.userId);

    // Target: ADMIN role in orgs[0], so the impersonated user has FLOW_READ via that role.
    target = await bootstrapTestUser(ds, seeded.orgs[0].organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.MEMBERSHIP_MANAGE], RoleENUM.ADMIN);
    membershipsToClean.push(target.roleMembershipId);
    usersToClean.push(target.user.userId);
  });

  afterAll(async () => {
    // End any leftover session for this admin and clean elevations + audits.
    await ds.query(`DELETE FROM impersonation_elevations WHERE "sessionId" IN (SELECT id FROM impersonation_sessions WHERE "adminUserId" = $1)`, [admin.user.userId]);
    await ds.query(`DELETE FROM impersonation_sessions WHERE "adminUserId" = $1`, [admin.user.userId]);
    await ds.query(`DELETE FROM platform_audit_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
    await Promise.all(membershipsToClean.map((id) => ds.getRepository(RoleMembership).delete({ roleMembershipId: id })));
    await Promise.all(usersToClean.map((id) => ds.getRepository(User).delete({ userId: id })));
    await seeded.cleanup();
    await app.close();
  });

  it('a role that staff give in the name of a member is in the audit log, with who got which (svc-1010-01)', async () => {
    const [{ organizationId }, other] = seeded.orgs;
    const auth = { Authorization: `Bearer ${admin.accessToken}`, 'X-Impersonation-Elevate': '1', 'X-Impersonation-Reason': Buffer.from('gives a role for ticket SUP-9002').toString('base64') };
    const added = await ds.getRepository(User).save(ds.getRepository(User).create({ emailOrUserName: `added-${Date.now()}@e2e.test`, name: 'Added', isAccountActive: true, tokenVersion: 1 }));
    usersToClean.push(added.userId);
    // The person that staff act as is in a second organization too, which the session is not for (svc-1008-03).
    const second = await ds.getRepository(RoleMembership).save({ userId: target.user.userId, organizationId: other.organizationId, roleId: (await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.VIEWER })).roleId, isActive: true });
    membershipsToClean.push(second.roleMembershipId);
    const byStaff = () => ds.getRepository(PlatformAuditLog).find({ where: { targetResourceId: added.userId, targetResourceType: 'role_membership' }, order: { createdAt: 'ASC' } });

    const own = await request(httpServer(app)).post(`/organizations/${organizationId}/memberships`).set('Authorization', `Bearer ${target.accessToken}`).send({ userId: added.userId, roleENUM: RoleENUM.VIEWER }).expect(201);
    const ownId = jsonBody<RoleMembership>(own).roleMembershipId;
    await request(httpServer(app)).delete(`/organizations/${organizationId}/memberships/${ownId}`).set('Authorization', `Bearer ${target.accessToken}`).expect(204);

    await request(httpServer(app)).post('/platform/impersonate').set(auth).send({ targetUserId: target.user.userId, targetOrgId: organizationId, reason: 'Roles e2e (SUP-9002)' }).expect(201);
    try {
      const listed = await request(httpServer(app)).get('/organizations').set(auth).expect(200);
      expect(jsonBody<{ items: { organizationId: string }[] }>(listed).items.map((o) => o.organizationId)).toEqual([organizationId]);

      const made = await request(httpServer(app)).post(`/organizations/${organizationId}/memberships`).set(auth).send({ userId: added.userId, roleENUM: RoleENUM.VIEWER }).expect(201);
      const { roleMembershipId } = jsonBody<RoleMembership>(made);
      await request(httpServer(app)).patch(`/organizations/${organizationId}/memberships/${roleMembershipId}`).set(auth).send({ roleENUM: RoleENUM.OPERATOR }).expect(200);
      await request(httpServer(app)).delete(`/organizations/${organizationId}/memberships/${roleMembershipId}`).set(auth).expect(204);

      // The rows are written after the answer.
      let rows = await byStaff();
      for (let i = 0; rows.length < 3 && i < 50; i++) {
        await new Promise((r) => setTimeout(r, 50));
        rows = await byStaff();
      }
      // What the person did without staff has none.
      expect(rows.map((r) => [r.action, r.metadata])).toEqual([
        ['membership.created', expect.objectContaining({ roleENUM: RoleENUM.VIEWER, roleMembershipId })],
        ['membership.updated', expect.objectContaining({ roleENUM: RoleENUM.OPERATOR, isActive: true })],
        ['membership.deleted', expect.objectContaining({ roleENUM: RoleENUM.OPERATOR })],
      ]);
      for (const row of rows) expect(row).toMatchObject({ actorUserId: admin.user.userId, targetOrgId: organizationId, impersonationSessionId: expect.any(String) as string });
    } finally {
      await request(httpServer(app)).post('/platform/impersonate/end').set(auth).expect(204);
      await ds.getRepository(RoleMembership).delete({ userId: added.userId });
    }
  });

  it('admin → impersonated → restored: full RBAC propagation', async () => {
    // 1. Start impersonation.
    await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        targetUserId: target.user.userId,
        targetOrgId: seeded.orgs[0].organizationId,
        reason: 'RBAC propagation e2e (SUP-9001)',
      })
      .expect(201);

    // 2. /platform/impersonate/current returns the session (exempt route runs as admin).
    const current = await request(httpServer(app)).get('/platform/impersonate/current').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    const currentBody = jsonBody<ImpersonationCurrent>(current);
    expect(currentBody.session?.targetUserId).toBe(target.user.userId);
    expect(currentBody.session?.targetOrgId).toBe(seeded.orgs[0].organizationId);

    // 3. Effective user CAN read effective org's flows.
    await request(httpServer(app)).get(`/organizations/${seeded.orgs[0].organizationId}/flows`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);

    // 4. Effective user CANNOT read other org's flows.
    await request(httpServer(app)).get(`/organizations/${seeded.orgs[1].organizationId}/flows`).set('Authorization', `Bearer ${admin.accessToken}`).expect(403);

    // 5. /platform/dashboard is suppressed (effective user lacks PLATFORM_ADMIN).
    await request(httpServer(app)).get('/platform/dashboard').set('Authorization', `Bearer ${admin.accessToken}`).expect(403);

    // 6. End impersonation.
    await request(httpServer(app)).post('/platform/impersonate/end').set('Authorization', `Bearer ${admin.accessToken}`).expect(204);

    // 7. /platform/dashboard works again.
    await request(httpServer(app)).get('/platform/dashboard').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
  });
});
