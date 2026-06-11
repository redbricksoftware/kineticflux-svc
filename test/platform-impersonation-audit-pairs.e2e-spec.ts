/**
 * Platform impersonation e2e — start/end audit pairs.
 *
 * Verifies the START and END of an impersonation session each produce one
 * platform_audit_logs row, both linked to the same impersonationSessionId,
 * AND that calling END twice is idempotent (only one .ended row).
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

describe('Platform impersonation — start/end audit pairs (e2e)', () => {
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

  it('start emits .started; end emits .ended; both reference the same sessionId', async () => {
    const start = await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        targetUserId: target.user.userId,
        targetOrgId: seeded.orgs[0].organizationId,
        reason: 'audit pairs e2e (SUP-9003)',
      })
      .expect(201);
    const sessionId = jsonBody<{ id: string }>(start).id;

    await request(httpServer(app)).post('/platform/impersonate/end').set('Authorization', `Bearer ${admin.accessToken}`).expect(204);

    const rows = await ds.query<{ action: string }[]>(`SELECT action FROM platform_audit_logs WHERE "impersonationSessionId" = $1 ORDER BY "createdAt" ASC`, [sessionId]);
    const actions = rows.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['platform.impersonation.started', 'platform.impersonation.ended']));
  });

  it('end is idempotent — calling twice does not produce two ended rows', async () => {
    const start = await request(httpServer(app))
      .post('/platform/impersonate')
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        targetUserId: target.user.userId,
        targetOrgId: seeded.orgs[0].organizationId,
        reason: 'idempotent end e2e (SUP-9003B)',
      })
      .expect(201);
    const sessionId = jsonBody<{ id: string }>(start).id;

    await request(httpServer(app)).post('/platform/impersonate/end').set('Authorization', `Bearer ${admin.accessToken}`).expect(204);
    await request(httpServer(app)).post('/platform/impersonate/end').set('Authorization', `Bearer ${admin.accessToken}`).expect(204);

    const endedRows = await ds.query<{ id: string }[]>(`SELECT id FROM platform_audit_logs WHERE "impersonationSessionId" = $1 AND action = 'platform.impersonation.ended'`, [sessionId]);
    expect(endedRows).toHaveLength(1);
  });
});
