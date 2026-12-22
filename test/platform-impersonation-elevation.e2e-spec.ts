// svc/test/platform-impersonation-elevation.e2e-spec.ts
/**
 * Platform impersonation e2e — elevation flow.
 *
 * Three scenarios:
 *   1. Write without elevation → 403 IMPERSONATION_READ_ONLY
 *   2. Write with elevation but reason too short → 400 ELEVATION_REASON_INVALID
 *   3. Valid write → 201 + elevation row recorded + flow.created event-log
 *      row carries impersonationSessionId
 */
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

/** Poll until predicate returns true, bounded by attempts × delayMs. */
async function pollUntilTrue(predicate: () => Promise<boolean>, attempts = 60, delayMs = 50): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  if (await predicate()) return;
  throw new Error(`pollUntilTrue timed out after ${attempts * delayMs}ms`);
}

describe('Platform impersonation — elevation flow (e2e)', () => {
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
    const m1 = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: admin.user.userId,
        organizationId: undefined,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );
    membershipsToClean.push(m1.roleMembershipId);
    usersToClean.push(admin.user.userId);

    // Target needs FLOW_EDIT in orgs[0] so the impersonated write isn't 403'd
    // by PermissionsRESTGuard — the elevation header pattern doesn't grant
    // permissions, only bypasses the RO-during-impersonation restriction.
    target = await bootstrapTestUser(ds, seeded.orgs[0].organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
    membershipsToClean.push(target.roleMembershipId);
    usersToClean.push(target.user.userId);
  });

  afterAll(async () => {
    await ds.query(`DELETE FROM impersonation_elevations WHERE "sessionId" IN (SELECT id FROM impersonation_sessions WHERE "adminUserId" = $1)`, [admin.user.userId]);
    await ds.query(`DELETE FROM impersonation_sessions WHERE "adminUserId" = $1`, [admin.user.userId]);
    await ds.query(`DELETE FROM platform_audit_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
    await ds.query(`DELETE FROM platform_event_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
    // Clean up flows created during impersonation. The flow controller uses
    // req.user.sub (the ADMIN's JWT sub) as createdByUserId, even during
    // impersonation — so clean by admin.user.userId, not target.user.userId.
    // See the sibling history suite (platform-impersonation-history.e2e-spec.ts)
    // for the authoritative comment on this behaviour (svc-39-F12).
    await ds.query(`DELETE FROM flow_versions WHERE "createdByUserId" = $1`, [admin.user.userId]);
    await ds.query(`DELETE FROM flows WHERE "organizationId" = $1 AND name IN ('no-elevation flow', 'short-reason flow', 'elevated-write flow')`, [seeded.orgs[0].organizationId]);
    await Promise.all(membershipsToClean.map((id) => ds.getRepository(RoleMembership).delete({ roleMembershipId: id })));
    await Promise.all(usersToClean.map((id) => ds.getRepository(User).delete({ userId: id })));
    await seeded.cleanup();
    await app.close();
  });

  async function startSessionAndGetId(): Promise<string> {
    const res = await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        targetUserId: target.user.userId,
        targetOrgId: seeded.orgs[0].organizationId,
        reason: 'elevation flow e2e (SUP-9002)',
      })
      .expect(201);
    return jsonBody<{ id: string }>(res).id;
  }

  async function endSession(): Promise<void> {
    await request(httpServer(app)).post('/platform/impersonate/end').set('Authorization', `Bearer ${admin.accessToken}`).expect(204);
  }

  it('write without elevation headers → 403 IMPERSONATION_READ_ONLY', async () => {
    await startSessionAndGetId();
    const res = await request(httpServer(app)).post(`/organizations/${seeded.orgs[0].organizationId}/flows`).set('Authorization', `Bearer ${admin.accessToken}`).send({ name: 'no-elevation flow' }).expect(403);
    const body = jsonBody<{ code?: string; message?: { code?: string } }>(res);
    expect(body.code ?? body.message?.code).toBe('IMPERSONATION_READ_ONLY');
    await endSession();
  });

  it('write with too-short reason → 400 ELEVATION_REASON_INVALID', async () => {
    await startSessionAndGetId();
    const res = await request(httpServer(app))
      .post(`/organizations/${seeded.orgs[0].organizationId}/flows`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .set('X-Impersonation-Elevate', '1')
      .set('X-Impersonation-Reason', 'too short')
      .send({ name: 'short-reason flow' })
      .expect(400);
    const body = jsonBody<{ code?: string; message?: { code?: string } }>(res);
    expect(body.code ?? body.message?.code).toBe('ELEVATION_REASON_INVALID');
    await endSession();
  });

  it('valid elevation → 201 + elevation row + event-log row carries sessionId', async () => {
    const sessionId = await startSessionAndGetId();

    await request(httpServer(app))
      .post(`/organizations/${seeded.orgs[0].organizationId}/flows`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .set('X-Impersonation-Elevate', '1')
      // base64, as web sends it (impersonationReasonTransport.ts)
      .set('X-Impersonation-Reason', Buffer.from('creating PoC flow for ticket SUP-9002').toString('base64'))
      .send({ name: 'elevated-write flow' })
      .expect(201);

    // 1. Elevation row recorded BEFORE the handler ran.
    const elev = await ds.query<{ method: string; outcome: string; reason: string }[]>(`SELECT * FROM impersonation_elevations WHERE "sessionId" = $1`, [sessionId]);
    expect(elev).toHaveLength(1);
    expect(elev[0].method).toBe('POST');
    expect(elev[0].outcome).toBe('allowed');
    expect(elev[0].reason).toBe('creating PoC flow for ticket SUP-9002');

    // 2. The event-log row for the flow.created event was tagged via ALS.
    //    Poll until the async wildcard listener has written the row.
    await pollUntilTrue(async () => {
      const rows = await ds.query<unknown[]>(`SELECT 1 FROM platform_event_logs WHERE "eventName" = 'flow.created' AND "impersonationSessionId" = $1`, [sessionId]);
      return rows.length > 0;
    });
    const eventRows = await ds.query<unknown[]>(`SELECT * FROM platform_event_logs WHERE "eventName" = 'flow.created' AND "impersonationSessionId" = $1`, [sessionId]);
    expect(eventRows.length).toBeGreaterThan(0);

    await endSession();
  });
});
