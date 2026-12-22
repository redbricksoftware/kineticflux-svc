/**
 * E2E coverage for the per-user Assist Config (BYO-key) endpoints.
 * Route: /organizations/:orgId/assist-config/me
 *
 * Covers:
 *  1. PATCH /me sets provider/modelId/apiKey → 200, body hasApiKey:true, apiKey NOT in body
 *  2. GET /me → hasApiKey:true, no apiKey field in body
 *  3. A SECOND user's GET /me returns empty state (hasApiKey:false) — self-scoping isolation
 *  4. DELETE /me → subsequent GET /me shows hasApiKey:false
 *  5. A user lacking FLOW_EDIT → 403 on GET /me
 *
 * VaultClient is mocked (same pattern as assist-config.e2e-spec.ts) to avoid
 * requiring a live Vault instance for PATCH. The key write/read/delete path
 * is exercised end-to-end through the svc service layer; only the actual Vault
 * network call is stubbed.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AssistProviderENUM, PermissionENUM, RoleENUM, SecretRef } from '@kineticflux/shared-dto';
import type { AssistUserConfigViewDTO } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import type { AssistAvailabilityViewDTO } from '../src/assist-config/dto/assist-availability.dto.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { AssistUserConfig } from '../src/assist-config/entities/assist-user-config.entity.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { httpServer, jsonBody } from './helpers/http.js';

// ─── Suite ───────────────────────────────────────────────────────────────────

describe('Assist User Config — /me endpoints (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let vaultMock: { write: jest.Mock; read: jest.Mock; delete: jest.Mock; kvCurrentVersion: jest.Mock; kvDeleteMetadata: jest.Mock; writePolicy: jest.Mock };

  let orgId: string;

  // Primary user: has FLOW_EDIT
  let userA: BootstrappedUser;
  // Second user: has FLOW_EDIT — proves self-scoping isolation
  let userB: BootstrappedUser;
  // Third user: has NO permissions (no FLOW_EDIT) — proves 403 gating
  let userNoPerms: BootstrappedUser;

  beforeAll(async () => {
    vaultMock = {
      write: jest.fn().mockResolvedValue(undefined),
      read: jest.fn().mockResolvedValue('fake-api-key-value'),
      delete: jest.fn().mockResolvedValue(undefined),
      kvCurrentVersion: jest.fn().mockResolvedValue(1),
      kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
      // VaultPolicyProvisionerService.onApplicationBootstrap calls writePolicy
      writePolicy: jest.fn().mockResolvedValue(undefined),
    };

    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue(vaultMock)
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    const fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;

    // FLOW_EDIT is required by the controller; ADMIN role grants it.
    userA = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
    userB = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
    // Empty perms array → empty JWT permissions → 403 on FLOW_EDIT-gated routes
    userNoPerms = await bootstrapTestUser(ds, orgId, jwt, [], RoleENUM.MEMBER);
  }, 90_000);

  afterAll(async () => {
    // Clean up in FK order
    await ds.getRepository(AssistUserConfig).delete({ organizationId: orgId });
    await ds.getRepository(SecretRef).delete({ organizationId: orgId });

    await deleteBootstrappedUser(ds, userA);
    await deleteBootstrappedUser(ds, userB);
    await deleteBootstrappedUser(ds, userNoPerms);
    await deleteSeededOrg(ds, orgId);
    await app.close();
  });

  beforeEach(() => {
    vaultMock.write.mockClear();
    vaultMock.read.mockClear();
    vaultMock.delete.mockClear();
    vaultMock.kvDeleteMetadata.mockClear();
    vaultMock.writePolicy.mockClear();
  });

  // ─── 1. PATCH /me: sets config, hasApiKey:true, apiKey NOT in body ──────────

  describe('PATCH /me — initial setup (userA)', () => {
    it('returns 200 with hasApiKey:true, no apiKey field in body', async () => {
      const res = await request(httpServer(app))
        .patch(`/organizations/${orgId}/assist-config/me`)
        .set('Authorization', `Bearer ${userA.accessToken}`)
        .send({
          provider: AssistProviderENUM.ANTHROPIC,
          modelId: 'claude-opus-5-6',
          apiKey: 'sk-ant-e2e',
        })
        .expect(200);

      const body = jsonBody<AssistUserConfigViewDTO>(res);
      expect(body.hasApiKey).toBe(true);
      expect(body.provider).toBe(AssistProviderENUM.ANTHROPIC);
      expect(body.modelId).toBe('claude-opus-5-6');
      // API key must NEVER be echoed
      expect('apiKey' in body).toBe(false);
      expect(vaultMock.write).toHaveBeenCalledTimes(1);
    });
  });

  // ─── 2. GET /me: hasApiKey:true, no apiKey field ────────────────────────────

  describe('GET /me — userA sees their config', () => {
    it('returns 200 with hasApiKey:true and no apiKey in body', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgId}/assist-config/me`).set('Authorization', `Bearer ${userA.accessToken}`).expect(200);

      const body = jsonBody<AssistUserConfigViewDTO>(res);
      expect(body.hasApiKey).toBe(true);
      expect(body.provider).toBe(AssistProviderENUM.ANTHROPIC);
      expect('apiKey' in body).toBe(false);
    });
  });

  // ─── 3. GET /me for userB: empty state (proves self-scoping) ────────────────

  describe('GET /me — userB sees their OWN (empty) config', () => {
    it('returns 200 with hasApiKey:false (userB has no config yet)', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgId}/assist-config/me`).set('Authorization', `Bearer ${userB.accessToken}`).expect(200);

      const body = jsonBody<AssistUserConfigViewDTO>(res);
      // userB hasn't set up a config — should see empty state
      expect(body.hasApiKey).toBe(false);
      expect(body.provider).toBeNull();
    });
  });

  // ─── 4. DELETE /me: subsequent GET shows hasApiKey:false ────────────────────

  describe('DELETE /me → GET /me shows empty state (userA)', () => {
    it('DELETE returns 204 and subsequent GET shows hasApiKey:false', async () => {
      const { apiKeySecretRefId } = await ds.getRepository(AssistUserConfig).findOneByOrFail({ organizationId: orgId, userId: userA.user.userId });
      const { vaultPath } = await ds.getRepository(SecretRef).findOneByOrFail({ organizationId: orgId, secretRefId: apiKeySecretRefId! });
      await request(httpServer(app)).delete(`/organizations/${orgId}/assist-config/me`).set('Authorization', `Bearer ${userA.accessToken}`).expect(204);

      // The key is destroyed in all its versions after the time for which old values
      // are kept (svc-919-05); `delete` would only hide the last one.
      expect(await ds.query(`SELECT "wasInUse", "destroyAfter" > now() + interval '6 days' AS "kept" FROM "secret_value_purges" WHERE "organizationId" = $1 AND "vaultPath" = $2`, [orgId, vaultPath])).toEqual([{ wasInUse: true, kept: true }]);
      expect(vaultMock.kvDeleteMetadata).not.toHaveBeenCalled();
      expect(vaultMock.delete).not.toHaveBeenCalled();

      // Subsequent GET shows empty state
      const getRes = await request(httpServer(app)).get(`/organizations/${orgId}/assist-config/me`).set('Authorization', `Bearer ${userA.accessToken}`).expect(200);

      const body = jsonBody<AssistUserConfigViewDTO>(getRes);
      expect(body.hasApiKey).toBe(false);
      expect(body.provider).toBeNull();
    });
  });

  // ─── 5. 403 for user without FLOW_EDIT ──────────────────────────────────────

  describe('permission gating', () => {
    it('tells a member without the right to configure whether he can use Assist (web-007-02), and nobody else', async () => {
      const url = `/organizations/${orgId}/assist-config`;
      const get = (path: string, user: BootstrappedUser) => request(httpServer(app)).get(path).set('Authorization', `Bearer ${user.accessToken}`);
      const member = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
      try {
        await get(url, member).expect(403);
        const res = await get(`${url}/me/availability`, member).expect(200);
        const { mine, org } = jsonBody<AssistAvailabilityViewDTO>(res);
        expect(mine).toEqual(org);
        expect(Object.keys(org).sort()).toEqual(['available', 'reason']);
        await get(`${url}/me/availability`, userNoPerms).expect(403);
      } finally {
        await deleteBootstrappedUser(ds, member);
      }
    });

    it('GET /me returns 403 for user without FLOW_EDIT', async () => {
      await request(httpServer(app)).get(`/organizations/${orgId}/assist-config/me`).set('Authorization', `Bearer ${userNoPerms.accessToken}`).expect(403);
    });

    it('PATCH /me returns 403 for user without FLOW_EDIT', async () => {
      await request(httpServer(app)).patch(`/organizations/${orgId}/assist-config/me`).set('Authorization', `Bearer ${userNoPerms.accessToken}`).send({ provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' }).expect(403);
    });

    it('DELETE /me returns 403 for user without FLOW_EDIT', async () => {
      await request(httpServer(app)).delete(`/organizations/${orgId}/assist-config/me`).set('Authorization', `Bearer ${userNoPerms.accessToken}`).expect(403);
    });
  });
});
