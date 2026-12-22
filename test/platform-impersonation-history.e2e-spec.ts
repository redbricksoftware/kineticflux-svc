// svc/test/platform-impersonation-history.e2e-spec.ts
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { httpServer, jsonBody } from './helpers/http.js';

describe('Platform impersonation — history + detail (e2e)', () => {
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
    admin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE]);
    const m1 = await ds.getRepository(RoleMembership).save(ds.getRepository(RoleMembership).create({ userId: admin.user.userId, organizationId: undefined, roleId: platformRole.roleId, isActive: true }));
    membershipsToClean.push(m1.roleMembershipId);
    usersToClean.push(admin.user.userId);

    target = await bootstrapTestUser(ds, seeded.orgs[0].organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
    membershipsToClean.push(target.roleMembershipId);
    usersToClean.push(target.user.userId);
  });

  afterAll(async () => {
    await ds.query(`DELETE FROM impersonation_elevations WHERE "sessionId" IN (SELECT id FROM impersonation_sessions WHERE "adminUserId" = $1)`, [admin.user.userId]);
    await ds.query(`DELETE FROM impersonation_sessions WHERE "adminUserId" = $1`, [admin.user.userId]);
    await ds.query(`DELETE FROM platform_audit_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
    await ds.query(`DELETE FROM platform_event_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
    // The flow controller uses req.user.sub (admin's JWT sub) as createdByUserId,
    // even during impersonation — so clean by admin.user.userId.
    await ds.query(`DELETE FROM flow_versions WHERE "createdByUserId" = $1`, [admin.user.userId]);
    await ds.query(`DELETE FROM flows WHERE name = 'history-flow' AND "organizationId" = $1`, [seeded.orgs[0].organizationId]);
    await Promise.all(membershipsToClean.map((id) => ds.getRepository(RoleMembership).delete({ roleMembershipId: id })));
    await Promise.all(usersToClean.map((id) => ds.getRepository(User).delete({ userId: id })));
    await seeded.cleanup();
    await app.close();
  });

  it('history paginates and detail returns elevations', async () => {
    // Start + elevate (write one flow) + end.
    const start = await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        targetUserId: target.user.userId,
        targetOrgId: seeded.orgs[0].organizationId,
        reason: 'history+detail e2e (SUP-9005)',
      })
      .expect(201);
    const sessionId = jsonBody<{ id: string }>(start).id;

    await request(httpServer(app))
      .post(`/organizations/${seeded.orgs[0].organizationId}/flows`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .set('X-Impersonation-Elevate', '1')
      // base64, as web sends it (impersonationReasonTransport.ts)
      .set('X-Impersonation-Reason', Buffer.from('history e2e - create one flow for SUP-9005').toString('base64'))
      .send({ name: 'history-flow' })
      .expect(201);

    await request(httpServer(app)).post('/platform/impersonate/end').set('Authorization', `Bearer ${admin.accessToken}`).expect(204);

    // 1. History page returns the session, ordered DESC by startedAt.
    const hist = await request(httpServer(app)).get('/platform/impersonate/history').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    const histBody = jsonBody<{ items: { session?: { id?: string }; elevationCount: number }[] }>(hist);
    expect(histBody.items.length).toBeGreaterThan(0);
    const ourItem = histBody.items.find((i) => i.session?.id === sessionId);
    expect(ourItem).toBeDefined();
    expect(ourItem?.elevationCount).toBe(1);

    // 2. Detail returns the elevation timeline.
    const detail = await request(httpServer(app)).get(`/platform/impersonate/sessions/${sessionId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    const detailBody = jsonBody<{ elevations: { reason: string }[] }>(detail);
    expect(detailBody.elevations).toHaveLength(1);
    expect(detailBody.elevations[0].reason).toContain('SUP-9005');
  });
});
