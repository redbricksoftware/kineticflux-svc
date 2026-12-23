/**
 * OrgVault e2e — happy-path suite (Task 13.1).
 *
 * Test shape: NestJS TestingModule + real Postgres (docker `postgresdb`) +
 * **real Vault testcontainer** (booted once by Jest globalSetup; see
 * `svc/test/helpers/vaultTestcontainer.ts`). The production `VaultClient`
 * wired through `AppModule` talks to Transit + KV v2 + identity inside the
 * container, so HKDF derivation, AES-GCM inner-wrap, Shamir split/combine,
 * canary verify, and resolve-secrets chain-decrypt all execute against real
 * Vault APIs against real DB rows.
 *
 * Skipped cleanly when `KF_E2E_VAULT=skip` (Docker unavailable) — see
 * `isVaultE2EEnabled()`.
 *
 * Covered scenarios:
 *  1. initialize — creates vault, returns generatedToken + recovery shares
 *  2. create 3 SecretRefs — each row has migrationState=PHASE2, wrappedDek non-null
 *  3. lock — evicts K_derived cache
 *  4. create SecretRef while locked → 409 VAULT_LOCKED
 *  5. verify-token — repopulates cache
 *  6. create another SecretRef while unlocked → PHASE2
 *  7. resolve-secrets via internal endpoint → plaintext map
 *  8. rotate — bumps kekVersion
 *  9. resolve-secrets post-rotation → still works
 * 10. sensitive-value leak check — no cipherblobs appear in non-init/non-internal responses
 */

import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import { FlowRun, OrganizationVault, OrgVaultRecoveryShare, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SecretAccessLog, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { AppModule } from '../src/app.module.js';
import { KDerivedCacheService } from '../src/orgVault/services/kDerivedCache.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { isVaultE2EEnabled } from './helpers/vaultTestcontainer.js';
import { jsonBody, httpServer, internalHmacHeaders } from './helpers/http.js';

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

describeVault('OrgVault happy-path (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let kDerivedCache: KDerivedCacheService;

  let fixture: SeededFixture;
  let admin: BootstrappedUser;
  let internalToken: string;
  let originalSvcInternalToken: string | undefined;

  // Captured across steps
  let capturedToken: string;
  const createdSecretRefIds: string[] = [];
  let flowRunId: string;

  beforeAll(async () => {
    // Capture the original value so afterAll can restore it, preventing this
    // suite's token from leaking into sibling suites that run in the same worker
    // and rely on the absence or a different value of SVC_INTERNAL_TOKEN.
    originalSvcInternalToken = process.env.SVC_INTERNAL_TOKEN;
    internalToken = 'e2e-internal-token-with-sufficient-length-for-guard';
    process.env.SVC_INTERNAL_TOKEN = internalToken;

    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = module.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    // Install rawBody capture so InternalRunnerGuard can verify the v2 HMAC body-binding.
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    kDerivedCache = module.get(KDerivedCacheService);

    fixture = await seedOrgAndFlow(ds);

    admin = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS, PermissionENUM.SECRET_MANAGE, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);

    // Seed a FlowRun so resolve-secrets can look it up.
    const flowGraph = (fixture.flow as { data?: unknown }).data ?? { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
    const savedRun = await ds.getRepository(FlowRun).save(
      ds.getRepository(FlowRun).create({
        organizationId: fixture.org.organizationId,
        flowId: fixture.flow.flowId,
        actorUserId: admin.user.userId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.MANUAL_UI,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 0,
        autoRetry: false,
        inputs: {},
        flowSnapshot: flowGraph,
      }),
    );
    flowRunId = savedRun.flowRunId;
  }, 90_000);

  afterAll(async () => {
    // Restore the original SVC_INTERNAL_TOKEN so sibling suites in the same worker
    // are not affected by the value this suite set.
    if (originalSvcInternalToken === undefined) {
      delete process.env.SVC_INTERNAL_TOKEN;
    } else {
      process.env.SVC_INTERNAL_TOKEN = originalSvcInternalToken;
    }

    // Cleanup in FK order: SecretAccessLog → OrgVaultRecoveryShare → OrganizationVault →
    // FlowRun → SecretRef → org (deleteSeededOrg handles the rest)
    const orgId = fixture?.org?.organizationId;
    if (orgId) {
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
      await ds.getRepository(OrgVaultRecoveryShare).delete({ organizationId: orgId });
      await ds.getRepository(OrganizationVault).delete({ organizationId: orgId });
      await ds.getRepository(FlowRun).delete({ organizationId: orgId });
    }
    if (admin) await deleteBootstrappedUser(ds, admin);
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Step 1 — Initialize vault with 3-of-5 recovery shares
  // ---------------------------------------------------------------------------
  it('step 1: POST /vault/initialize — creates vault + returns generatedToken + 5 shares', async () => {
    const retryKey = randomBytes(32).toString('base64url');
    const initialize = (key: string) =>
      request(httpServer(app))
        .post(`/organizations/${fixture.org.organizationId}/vault/initialize`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .set('Idempotency-Key', key)
        .send({
          recovery: { totalShares: 5, threshold: 3 },
        });
    const res = await initialize(retryKey);

    expect(res.status).toBe(201);
    const body = jsonBody<{ status: string; kekVersion: number; sharesGenerated: number; recoveryShares: string[]; generatedToken: string }>(res);
    expect(body.status).toBe('ACTIVE');
    expect(body.kekVersion).toBe(1);
    expect(body.sharesGenerated).toBe(5);
    expect(Array.isArray(body.recoveryShares)).toBe(true);
    expect(body.recoveryShares).toHaveLength(5);
    expect(typeof body.generatedToken).toBe('string');
    expect(body.generatedToken.length).toBeGreaterThanOrEqual(32);

    capturedToken = body.generatedToken;

    // The answer was lost: the same request gets it again (web-910-02).
    const again = await initialize(retryKey);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ generatedToken: capturedToken, sharesGenerated: 5 });
    expect((await initialize(randomBytes(32).toString('base64url'))).status).toBe(409);
    expect((await initialize('too-short')).status).toBe(400);

    // Verify row in DB
    const vaultRow = await ds.getRepository(OrganizationVault).findOneOrFail({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(vaultRow.status).toBe('ACTIVE');
    expect(vaultRow.kekVersion).toBe(1);
    expect(vaultRow.canaryCiphertext).toBeTruthy();
    expect(vaultRow.transitKeyName).toBe(`org-kek-${fixture.org.organizationId}`);

    // Verify 5 recovery share rows
    const shareRows = await ds.getRepository(OrgVaultRecoveryShare).find({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(shareRows).toHaveLength(5);
  });

  // ---------------------------------------------------------------------------
  // Step 2 — Create 3 SecretRefs → each gets PHASE2 + wrappedDek
  // ---------------------------------------------------------------------------
  it('step 2: create 3 SecretRefs — each row has migrationState=PHASE2 and non-null wrappedDek', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await request(httpServer(app))
        .post(`/organizations/${fixture.org.organizationId}/secret-refs`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ name: `e2e-secret-${i}`, kind: SecretKindENUM.API_KEY, value: `plaintext-value-${i}` });

      expect(res.status).toBe(201);
      const body = jsonBody<{ secretRefId: string }>(res);
      expect(body.secretRefId).toBeTruthy();
      createdSecretRefIds.push(body.secretRefId);
    }

    // Verify DB rows
    for (const id of createdSecretRefIds) {
      const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: id } });
      expect(ref.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
      expect(ref.wrappedDek).toBeTruthy();
      expect(ref.kekVersion).toBe(1);
    }
  });

  // ---------------------------------------------------------------------------
  // Step 3 — Lock vault
  // ---------------------------------------------------------------------------
  it('step 3: POST /vault/lock — evicts cache, returns { locked: true }', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/vault/lock`).set('Authorization', `Bearer ${admin.accessToken}`).send({});

    expect(res.status).toBe(200);
    expect(jsonBody<{ status: string }>(res).status).toBe('LOCKED');

    // Cache should be cold
    const cached = kDerivedCache.getForKekVersion(fixture.org.organizationId, 1);
    expect(cached).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Step 4 — Create SecretRef while locked → 409
  // ---------------------------------------------------------------------------
  it('step 4: create SecretRef while vault locked → 409 VAULT_LOCKED', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/secret-refs`).set('Authorization', `Bearer ${admin.accessToken}`).send({ name: 'locked-attempt', kind: SecretKindENUM.GENERIC, value: 'value' });

    expect(res.status).toBe(409);
    expect(JSON.stringify(jsonBody<unknown>(res))).toContain('VAULT_LOCKED');
  });

  // ---------------------------------------------------------------------------
  // Step 5 — Verify-token → repopulates cache
  // ---------------------------------------------------------------------------
  it('step 5: POST /vault/verify-token — repopulates K_derived cache', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/vault/verify-token`).set('Authorization', `Bearer ${admin.accessToken}`).send({ orgToken: capturedToken });

    expect(res.status).toBe(200);
    expect(jsonBody<{ valid: boolean }>(res).valid).toBe(true);

    // Cache should be warm again
    const cached = kDerivedCache.getForKekVersion(fixture.org.organizationId, 1);
    expect(cached).toBeInstanceOf(Buffer);
    expect(cached!.length).toBe(32);
  });

  // ---------------------------------------------------------------------------
  // Step 6 — Create another SecretRef after unlock → PHASE2
  // ---------------------------------------------------------------------------
  it('step 6: create SecretRef after unlock → PHASE2', async () => {
    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/secret-refs`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ name: 'post-unlock-secret', kind: SecretKindENUM.GENERIC, value: 'unlocked-value' });

    expect(res.status).toBe(201);
    const refId = jsonBody<{ secretRefId: string }>(res).secretRefId;
    createdSecretRefIds.push(refId);

    const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: refId } });
    expect(ref.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
    expect(ref.wrappedDek).toBeTruthy();
  });

  // ---------------------------------------------------------------------------
  // Step 7 — Resolve secrets via internal endpoint
  // ---------------------------------------------------------------------------
  it('step 7: POST /internal/runs/:runId/resolve-secrets → plaintext map', async () => {
    const path = `/internal/runs/${flowRunId}/resolve-secrets`;
    const reqBody = { secretRefIds: createdSecretRefIds };
    const res = await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${internalToken}`)
      .set(internalHmacHeaders(internalToken, 'POST', path, reqBody))
      .send(reqBody);

    expect([200, 201]).toContain(res.status);
    const body = jsonBody<{ secrets: Record<string, string> }>(res);
    expect(body.secrets).toBeDefined();
    for (const id of createdSecretRefIds) {
      expect(typeof body.secrets[id]).toBe('string');
      expect(body.secrets[id].length).toBeGreaterThan(0);
    }
  });

  // ---------------------------------------------------------------------------
  // Step 8 — Rotate vault
  // ---------------------------------------------------------------------------
  it('step 8: POST /vault/rotate — bumps kekVersion and returns success', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/vault/rotate`).set('Authorization', `Bearer ${admin.accessToken}`).send({ currentToken: capturedToken });

    expect(res.status).toBe(200);
    const body = jsonBody<{ kekVersion: number; generatedToken: string }>(res);
    expect(body.kekVersion).toBe(2);
    expect(typeof body.generatedToken).toBe('string');

    capturedToken = body.generatedToken;

    // Verify DB kekVersion bumped
    const vaultRow = await ds.getRepository(OrganizationVault).findOneOrFail({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(vaultRow.kekVersion).toBe(2);
  });

  // ---------------------------------------------------------------------------
  // Step 9 — Resolve secrets post-rotation → still works
  // ---------------------------------------------------------------------------
  it('step 9: resolve-secrets post-rotation → still returns plaintext', async () => {
    // After rotation, all refs should have kekVersion=2; cache should hold new K_derived.
    const path = `/internal/runs/${flowRunId}/resolve-secrets`;
    const reqBody = { secretRefIds: createdSecretRefIds };
    const res = await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${internalToken}`)
      .set(internalHmacHeaders(internalToken, 'POST', path, reqBody))
      .send(reqBody);

    expect([200, 201]).toContain(res.status);
    const body = jsonBody<{ secrets: Record<string, string> }>(res);
    for (const id of createdSecretRefIds) {
      expect(typeof body.secrets[id]).toBe('string');
    }
  });

  // ---------------------------------------------------------------------------
  // Step 10 — No cipherblobs in non-init/non-internal responses
  // ---------------------------------------------------------------------------
  it('step 10: vault/status + secret-refs list responses do not leak wrappedDek / canary ciphertext', async () => {
    const [statusRes, listRes] = await Promise.all([
      request(httpServer(app)).get(`/organizations/${fixture.org.organizationId}/vault/status`).set('Authorization', `Bearer ${admin.accessToken}`),
      request(httpServer(app)).get(`/organizations/${fixture.org.organizationId}/secret-refs`).set('Authorization', `Bearer ${admin.accessToken}`),
    ]);

    const sensitivePatterns = [
      // vault:vN: ciphertext prefix
      /vault:v\d+:/,
      // base64 blobs 64+ chars that could be canary ciphertext or wrappedDek
      // (we look specifically for our stub prefix)
    ];

    for (const res of [statusRes, listRes]) {
      const body = JSON.stringify(jsonBody<unknown>(res));
      for (const pattern of sensitivePatterns) {
        expect(body).not.toMatch(pattern);
      }
      // wrappedDek must not appear in any list/status response body
      expect(body).not.toContain('wrappedDek');
      // canaryCiphertext must not appear
      expect(body).not.toContain('canaryCiphertext');
    }

    // status response should only have safe fields
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).toHaveProperty('status');
    expect(statusRes.body).toHaveProperty('kekVersion');
    expect(statusRes.body).not.toHaveProperty('canaryExpected');
    // Recovery-share config — step 1 initialised with { totalShares: 5, threshold: 3 }
    expect(statusRes.body).toHaveProperty('recoveryThreshold', 3);
    expect(statusRes.body).toHaveProperty('recoveryTotalShares', 5);

    // list response items should not expose vault internals
    expect(listRes.status).toBe(200);
    for (const item of listRes.body as unknown[]) {
      const serialized = JSON.stringify(item);
      expect(serialized).not.toContain('wrappedDek');
      expect(serialized).not.toContain('canaryCiphertext');
    }
  });

  it('step 11: GET /vault/operations — how a background operation ended, for those who may start one (web-059-05)', async () => {
    const url = `/organizations/${fixture.org.organizationId}/vault`;
    const get = (path: string, token = admin.accessToken) => request(httpServer(app)).get(`${url}/operations/${path}`).set('Authorization', `Bearer ${token}`);
    expect((await get('latest').expect(200)).body).toEqual({ operation: null });
    const { operationId } = jsonBody<{ operationId: string }>(await request(httpServer(app)).post(`${url}/migrate`).set('Authorization', `Bearer ${admin.accessToken}`).send({}).expect(202));
    let operation: { status?: string } = {};
    for (let i = 0; i < 100 && operation.status !== 'succeeded'; i++) {
      operation = jsonBody<{ status: string }>(await get(operationId).expect(200));
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(operation).toEqual({ operationId, kind: 'migration', status: 'succeeded', startedAt: expect.any(String) as unknown, endedAt: expect.any(String) as unknown, done: 0, failed: 0, total: 0, error: null });
    expect((await get('latest').expect(200)).body).toEqual({ operation });
    await get(fixture.org.organizationId).expect(404);
    await get('nonsense').expect(400);
    const viewer = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.VIEW_ORG_VAULT_STATUS]);
    try {
      await get(operationId, viewer.accessToken).expect(403);
      await get('latest', viewer.accessToken).expect(403);
    } finally {
      await deleteBootstrappedUser(ds, viewer);
    }
  });
});
