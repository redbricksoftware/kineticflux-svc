import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { AuthRouteAuditService } from '../src/auth/services/authRouteAudit.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';

/**
 * Proves the global deny-by-default RBAC pipeline (svc-auth-rbac.md HIGH):
 *   - global AccessTokenGuard (authentication) + PermissionsRESTGuard
 *     (authorization) are registered as APP_GUARD in AppModule;
 *   - @Public() routes serve without a JWT;
 *   - @NoPermissionCheck() routes require a JWT but no specific permission;
 *   - permission-gated routes return 401 (no token) / 403 (token, missing perm)
 *     / 200 (token + perm);
 *   - routes with their own auth (internal SVC_INTERNAL_TOKEN) still enforce it;
 *   - AuthRouteAuditService finds ZERO unguarded handlers in the real app, so a
 *     future guard-less route cannot ship silently.
 */
describe('Global RBAC guard pipeline (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgId: string;
  let reader: BootstrappedUser; // FLOW_READ
  let noPerms: BootstrappedUser; // authenticated, zero permissions

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    const fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;
    reader = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.VIEWER);
    noPerms = await bootstrapTestUser(ds, orgId, jwt, [], RoleENUM.VIEWER);
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, orgId);
    await deleteBootstrappedUser(ds, reader);
    await deleteBootstrappedUser(ds, noPerms);
    await app.close();
  });

  describe('boot-time route audit', () => {
    it('finds zero unguarded route handlers in the real AppModule', () => {
      const audit = app.get(AuthRouteAuditService);
      expect(audit.findUnguardedRoutes()).toEqual([]);
    });
  });

  describe('@Public() routes serve without authentication', () => {
    it('GET / (health) → 200 with no Authorization header', async () => {
      await request(httpServer(app)).get('/').expect(200);
    });

    it('GET /connectors/:vendor/credential-schema → not 401/403 with no auth (public)', async () => {
      const res = await request(httpServer(app)).get('/connectors/slack/credential-schema');
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(403);
    });
  });

  describe('permission-gated routes (global PermissionsRESTGuard)', () => {
    const flowsUrl = (): string => `/organizations/${orgId}/flows`;

    it('401 when no access token is presented (global AccessTokenGuard)', async () => {
      await request(httpServer(app)).get(flowsUrl()).expect(401);
    });

    it('403 when authenticated but missing FLOW_READ', async () => {
      await request(httpServer(app)).get(flowsUrl()).set('Authorization', `Bearer ${noPerms.accessToken}`).expect(403);
    });

    it('200 when authenticated and holding FLOW_READ', async () => {
      await request(httpServer(app)).get(flowsUrl()).set('Authorization', `Bearer ${reader.accessToken}`).expect(200);
    });
  });

  describe('@NoPermissionCheck() routes require auth but no specific permission', () => {
    it('GET /auth/profile → 401 without a token', async () => {
      await request(httpServer(app)).get('/auth/profile').expect(401);
    });

    it('GET /auth/profile → 200 for any authenticated user (no permission needed)', async () => {
      await request(httpServer(app)).get('/auth/profile').set('Authorization', `Bearer ${noPerms.accessToken}`).expect(200);
    });
  });

  describe('routes with their own auth still enforce it (not swallowed by the global pipeline)', () => {
    it('GET /internal/runs/:id/owner → 401 without the SVC_INTERNAL_TOKEN (own SseGatewayInternalGuard)', async () => {
      // @Public() exempts it from the global AccessTokenGuard, but its own
      // controller-scoped SseGatewayInternalGuard must still reject an unauthenticated call.
      const url = '/internal/runs/00000000-0000-0000-0000-000000000000/owner';
      const before = process.env['SVC_INTERNAL_TOKEN'];
      const dedicated = process.env['SSE_GATEWAY_INTERNAL_TOKEN'];
      try {
        // Without a configured token the guard refuses everybody, with 503. It takes the one of the gateway first.
        delete process.env['SSE_GATEWAY_INTERNAL_TOKEN'];
        delete process.env['SVC_INTERNAL_TOKEN'];
        await request(httpServer(app)).get(url).expect(503);
        process.env['SVC_INTERNAL_TOKEN'] = 'internal-token-of-this-test';
        await request(httpServer(app)).get(url).expect(401);
      } finally {
        if (before === undefined) delete process.env['SVC_INTERNAL_TOKEN'];
        else process.env['SVC_INTERNAL_TOKEN'] = before;
        if (dedicated !== undefined) process.env['SSE_GATEWAY_INTERNAL_TOKEN'] = dedicated;
      }
    });
  });
});
