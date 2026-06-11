// svc/test/platform-impersonation-invariants.e2e-spec.ts
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { PlatformImpersonationService } from '../src/platform/services/platformImpersonation.service.js';
import { bootstrapPlatformUser, bootstrapTestUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody } from './helpers/http.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';

/** Error envelope shape from the global exception filter. */
interface ErrorEnvelope {
  code?: string;
  message?: { code?: string };
}

/** Row shape for the impersonation_sessions endReason probe. */
interface SessionEndReasonRow {
  endReason: string | null;
}

describe('Platform impersonation — start invariants (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let seeded: SeededMultiOrg;
  let impersonationSvc: PlatformImpersonationService;
  let admin: BootstrappedUser;
  let peerAdmin: BootstrappedUser; // ALSO a platform admin → cannot be impersonated
  let memberA: BootstrappedUser; // member of orgs[0]
  let memberB: BootstrappedUser; // member of orgs[1]
  const membershipsToClean: string[] = [];
  const usersToClean: string[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    impersonationSvc = module.get(PlatformImpersonationService);

    seeded = await seedMultiOrg(ds, jwt);

    const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });

    admin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE]);
    const m1 = await ds.getRepository(RoleMembership).save(ds.getRepository(RoleMembership).create({ userId: admin.user.userId, organizationId: undefined, roleId: platformRole.roleId, isActive: true }));
    membershipsToClean.push(m1.roleMembershipId);
    usersToClean.push(admin.user.userId);

    // peerAdmin is also a platform admin — must NOT be impersonatable.
    peerAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);
    const m2 = await ds.getRepository(RoleMembership).save(ds.getRepository(RoleMembership).create({ userId: peerAdmin.user.userId, organizationId: undefined, roleId: platformRole.roleId, isActive: true }));
    membershipsToClean.push(m2.roleMembershipId);
    usersToClean.push(peerAdmin.user.userId);

    memberA = await bootstrapTestUser(ds, seeded.orgs[0].organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    membershipsToClean.push(memberA.roleMembershipId);
    usersToClean.push(memberA.user.userId);

    memberB = await bootstrapTestUser(ds, seeded.orgs[1].organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    membershipsToClean.push(memberB.roleMembershipId);
    usersToClean.push(memberB.user.userId);
  });

  afterAll(async () => {
    await ds.query(`DELETE FROM impersonation_elevations WHERE "sessionId" IN (SELECT id FROM impersonation_sessions WHERE "adminUserId" = $1)`, [admin.user.userId]);
    await ds.query(`DELETE FROM impersonation_sessions WHERE "adminUserId" = $1`, [admin.user.userId]);
    await ds.query(`DELETE FROM platform_audit_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
    await ds.query(`DELETE FROM platform_event_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
    await Promise.all(membershipsToClean.map((id) => ds.getRepository(RoleMembership).delete({ roleMembershipId: id })));
    await Promise.all(usersToClean.map((id) => ds.getRepository(User).delete({ userId: id })));
    await seeded.cleanup();
    await app.close();
  });

  it('rejects target = platform admin (403 TARGET_IS_PLATFORM_ADMIN)', async () => {
    const res = await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        targetUserId: peerAdmin.user.userId,
        targetOrgId: seeded.orgs[0].organizationId,
        reason: 'should never happen — peer is also platform admin',
      })
      .expect(403);
    const err = jsonBody<ErrorEnvelope>(res);
    expect(err.code ?? err.message?.code).toBe('TARGET_IS_PLATFORM_ADMIN');
  });

  it('rejects target not in target org (400 TARGET_NOT_IN_ORG)', async () => {
    const res = await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        targetUserId: memberA.user.userId, // member of orgs[0]
        targetOrgId: seeded.orgs[1].organizationId, // wrong org
        reason: 'should fail org membership check',
      })
      .expect(400);
    const err = jsonBody<ErrorEnvelope>(res);
    expect(err.code ?? err.message?.code).toBe('TARGET_NOT_IN_ORG');
  });

  it('starting a new session revokes any prior active session (service-layer invariant)', async () => {
    // The HTTP POST /platform/impersonate is intentionally blocked during an
    // active impersonation session (effective-user permissions suppress
    // PLATFORM_IMPERSONATE — the RBAC propagation test covers this). The
    // one-at-a-time revoke invariant lives in PlatformImpersonationService.start
    // and is tested here via the injected service, simulating the scenario where
    // two sessions overlap (e.g. session A never got ended because the sweeper
    // was down, and a new session B is started manually by the same admin).
    const sessionA = await impersonationSvc.start({
      adminUserId: admin.user.userId,
      adminRole: 'PLATFORM_ADMIN',
      targetUserId: memberA.user.userId,
      targetOrgId: seeded.orgs[0].organizationId,
      reason: 'first session for ticket SUP-9004A',
    });

    // Start session B via the service — must revoke session A.
    await impersonationSvc.start({
      adminUserId: admin.user.userId,
      adminRole: 'PLATFORM_ADMIN',
      targetUserId: memberB.user.userId,
      targetOrgId: seeded.orgs[1].organizationId,
      reason: 'second session for ticket SUP-9004B',
    });

    const rowA = await ds.query<SessionEndReasonRow[]>(`SELECT "endReason" FROM impersonation_sessions WHERE id = $1`, [sessionA.id]);
    expect(rowA[0].endReason).toBe('revoked');

    // End the active second session via HTTP for cleanliness.
    await request(httpServer(app)).post('/platform/impersonate/end').set('Authorization', `Bearer ${admin.accessToken}`).expect(204);
  });
});
