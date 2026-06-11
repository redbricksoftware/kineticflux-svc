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
});
