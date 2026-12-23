import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';

/** Poll until predicate returns true, bounded by attempts × delayMs. */
async function pollUntilTrue(predicate: () => Promise<boolean>, attempts = 60, delayMs = 50): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  if (await predicate()) return;
  throw new Error(`pollUntilTrue timed out after ${attempts * delayMs}ms`);
}
import request from 'supertest';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapPlatformUser, bootstrapTestUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { httpServer, jsonBody } from './helpers/http.js';

describe('Platform impersonation — three-bucket audit model (e2e)', () => {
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
    admin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE, PermissionENUM.FLOW_READ]);
    const m1 = await ds.getRepository(RoleMembership).save(ds.getRepository(RoleMembership).create({ userId: admin.user.userId, organizationId: undefined, roleId: platformRole.roleId, isActive: true }));
    membershipsToClean.push(m1.roleMembershipId);
    usersToClean.push(admin.user.userId);

    target = await bootstrapTestUser(ds, seeded.orgs[0].organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    membershipsToClean.push(target.roleMembershipId);
    usersToClean.push(target.user.userId);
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

  it('bucket 1: impersonated GET writes platform.impersonation.viewed', async () => {
    const start = await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        targetUserId: target.user.userId,
        targetOrgId: seeded.orgs[0].organizationId,
        reason: 'bucket 1 audit verification (SUP-9007A)',
      })
      .expect(201);
    const sessionId = jsonBody<{ id: string }>(start).id;

    await request(httpServer(app)).get(`/organizations/${seeded.orgs[0].organizationId}/flows`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);

    // The interceptor's audit write fires via finalize() after the handler responds.
    // Poll until the row is visible instead of using a fixed sleep.
    await pollUntilTrue(async () => {
      const rows = await ds.query<{ action: string }[]>(`SELECT action FROM platform_audit_logs WHERE "impersonationSessionId" = $1 AND action = 'platform.impersonation.viewed'`, [sessionId]);
      return rows.length > 0;
    });

    const rows = await ds.query<{ action: string }[]>(`SELECT action FROM platform_audit_logs WHERE "impersonationSessionId" = $1 AND action = 'platform.impersonation.viewed'`, [sessionId]);
    expect(rows.length).toBeGreaterThan(0);

    await request(httpServer(app)).post('/platform/impersonate/end').set('Authorization', `Bearer ${admin.accessToken}`).expect(204);
  });

  it('a session for one organization opens no other organization of the user (svc-085-01)', async () => {
    const [a, b] = seeded.orgs.map((o) => o.organizationId);
    const role = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.ADMIN } });
    const [other] = await ds.getRepository(RoleMembership).save([{ userId: target.user.userId, organizationId: b, roleId: role.roleId, isActive: true }]);
    const as = (path: string) => request(httpServer(app)).get(path).set('Authorization', `Bearer ${admin.accessToken}`);
    try {
      await request(httpServer(app)).post('/platform/impersonate').set('Authorization', `Bearer ${admin.accessToken}`).send({ targetUserId: target.user.userId, targetOrgId: a, reason: 'support-ticket-one-org' }).expect(201);
      await as(`/organizations/${a}/flows`).expect(200);
      await as(`/organizations/${b}/flows`).expect(403);
      await as(`/organizations/${b}/consent/pending`).expect(403);
    } finally {
      await request(httpServer(app)).post('/platform/impersonate/end').set('Authorization', `Bearer ${admin.accessToken}`).expect(204);
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: other.roleMembershipId });
    }
  });

  // Guards run before interceptors, so the one that writes the rows never saw these.
  it('a request that a guard refuses is audited too, with its status (svc-085-02)', async () => {
    const [a, b] = seeded.orgs.map((o) => o.organizationId);
    const as = (method: 'get' | 'post', path: string) => request(httpServer(app))[method](path).set('Authorization', `Bearer ${admin.accessToken}`);
    const start = await as('post', '/platform/impersonate').send({ targetUserId: target.user.userId, targetOrgId: a, reason: 'support-ticket-refused' }).expect(201);
    const sessionId = jsonBody<{ id: string }>(start).id;
    const rows = (): Promise<unknown[]> =>
      ds.query(`SELECT action, "actorUserId", "actorRole", "targetOrgId", metadata FROM platform_audit_logs WHERE "impersonationSessionId" = $1 AND action LIKE 'platform.impersonation.%' AND action NOT LIKE '%started' ORDER BY "createdAt"`, [sessionId]);
    try {
      await as('get', `/organizations/${b}/flows`).expect(403);
      await pollUntilTrue(async () => (await rows()).length === 1);
      await as('post', `/organizations/${a}/flows`).send({}).expect(403);
      await pollUntilTrue(async () => (await rows()).length === 2);
      await as('get', `/organizations/${a}/flows`).expect(200);
      await pollUntilTrue(async () => (await rows()).length === 3);
      await new Promise((r) => setTimeout(r, 100)); // no second row for the one that was allowed
      const refused = { action: 'platform.impersonation.refused', actorUserId: admin.user.userId, actorRole: 'PLATFORM_ADMIN' };
      expect(await rows()).toEqual([
        { ...refused, targetOrgId: b, metadata: expect.objectContaining({ method: 'GET', status: 403 }) as unknown },
        { ...refused, targetOrgId: a, metadata: expect.objectContaining({ method: 'POST', status: 403 }) as unknown },
        expect.objectContaining({ action: 'platform.impersonation.viewed', targetOrgId: a }),
      ]);
    } finally {
      await as('post', '/platform/impersonate/end').expect(204);
    }
  });

  it('a request with an id that is no UUID is audited, and one for a route that does not exist is not (svc-961-02)', async () => {
    const as = (method: 'get' | 'post', path: string) => request(httpServer(app))[method](path).set('Authorization', `Bearer ${admin.accessToken}`);
    const start = await as('post', '/platform/impersonate').send({ targetUserId: target.user.userId, targetOrgId: seeded.orgs[0].organizationId, reason: 'support-ticket-malformed' }).expect(201);
    const sessionId = jsonBody<{ id: string }>(start).id;
    const rows = (): Promise<unknown[]> =>
      ds.query(`SELECT action, "targetOrgId", metadata->>'method' AS method FROM platform_audit_logs WHERE "impersonationSessionId" = $1 AND action IN ('platform.impersonation.refused', 'platform.impersonation.viewed') ORDER BY "createdAt"`, [sessionId]);
    try {
      await as('get', '/organizations/no-such-route/at-all/anywhere').expect(404);
      await as('get', '/organizations/not-a-uuid/flows').expect(403);
      await pollUntilTrue(async () => (await rows()).length >= 1);
      await as('get', `/organizations/${seeded.orgs[0].organizationId}/flows/not-a-uuid`).expect(400);
      await pollUntilTrue(async () => (await rows()).length >= 2);
      expect(await rows()).toEqual([
        { action: 'platform.impersonation.refused', targetOrgId: null, method: 'GET' },
        { action: 'platform.impersonation.viewed', targetOrgId: seeded.orgs[0].organizationId, method: 'GET' },
      ]);
    } finally {
      await as('post', '/platform/impersonate/end').expect(204);
    }
  });

  it('bucket 2: non-impersonated GET /platform/flows writes NO audit row', async () => {
    const before = await ds.query<{ c: number }[]>(`SELECT COUNT(*)::int AS c FROM platform_audit_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
    await request(httpServer(app)).get('/platform/flows').set('Authorization', `Bearer ${admin.accessToken}`).expect(200);
    // Give the async listener time to write if it were going to — but we assert
    // the count does NOT increase, so we wait a short fixed window here.
    // A regression that writes an unwanted row is still caught because the count
    // assertion happens after this brief drain.
    await new Promise((r) => setTimeout(r, 100));
    const after = await ds.query<{ c: number }[]>(`SELECT COUNT(*)::int AS c FROM platform_audit_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
    expect(after[0].c).toBe(before[0].c);
  });

  it('bucket 3: non-impersonated detail GET writes the decorator action', async () => {
    const flowId = seeded.flowsByOrg[seeded.orgs[0].organizationId][0];

    await request(httpServer(app)).get(`/platform/flows/${seeded.orgs[0].organizationId}/${flowId}`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);

    // Poll until the decorator-triggered audit row appears.
    await pollUntilTrue(async () => {
      const rows = await ds.query<unknown[]>(`SELECT 1 FROM platform_audit_logs WHERE action = 'flow.viewed' AND "targetResourceId" = $1 AND "actorUserId" = $2`, [flowId, admin.user.userId]);
      return rows.length > 0;
    });

    const rows = await ds.query<{ action: string; targetResourceType: string; targetResourceId: string }[]>(
      `SELECT action, "targetResourceType", "targetResourceId" FROM platform_audit_logs
       WHERE action = 'flow.viewed' AND "targetResourceId" = $1 AND "actorUserId" = $2`,
      [flowId, admin.user.userId],
    );
    expect(rows.length).toBe(1);
    expect(rows[0].targetResourceType).toBe('flow');
  });
});
