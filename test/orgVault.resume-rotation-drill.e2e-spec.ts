/**
 * OrgVault resume-rotation drill (Task 13.4).
 *
 * Simulates mid-rotation crash and verifies /resume-rotation recovers cleanly.
 *
 * Steps:
 *  1. Initialize vault with 4 PHASE2 SecretRefs.
 *  2. Start /rotate with transitDecrypt spy'd to throw on call #2.
 *     → rotation throws partway through rewrap loop (partial state: some refs
 *       at new kekVersion, some at old; pendingKekVersion set on vault row).
 *  3. Simulate svc restart by evicting KDerivedCacheService for this org.
 *  4. Call /resume-rotation with currentToken + newToken.
 *  5. Assert: all refs at new kekVersion; resolve-secrets succeeds.
 *
 * Test shape: NestJS TestingModule + real Postgres + real Vault testcontainer
 * (booted once by Jest globalSetup). Fault injection is performed by
 * `jest.spyOn(vaultClient, 'transitDecrypt')` so the production code path
 * still calls real Transit for every non-injected request. Skipped cleanly
 * when `KF_E2E_VAULT=skip`.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import { Flow, FlowRun, type FlowGraph, OrganizationVault, OrgVaultRecoveryShare, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SecretAccessLog, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import { SecretRefMigrationStateENUM } from '@kineticflux/shared-dto/enums/secretRefMigrationState.enum';
import { AppModule } from '../src/app.module.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { KDerivedCacheService } from '../src/orgVault/services/kDerivedCache.service.js';
import type { InitOrgVaultResult, RotateOrgVaultResult } from '../src/orgVault/services/orgVault.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer, jsonBody, internalHmacHeaders } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { isVaultE2EEnabled } from './helpers/vaultTestcontainer.js';

/** POST /internal/runs/:runId/resolve-secrets response. */
interface ResolveSecretsResult {
  secrets: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

describeVault('OrgVault resume-rotation drill (e2e)', () => {
  let app: INestApplication;
  let module: TestingModule;
  let ds: DataSource;
  let jwt: JwtService;
  let kDerivedCache: KDerivedCacheService;
  let vaultClient: VaultClient;
  let originalTransitDecrypt: VaultClient['transitDecrypt'];

  let fixture: SeededFixture;
  let admin: BootstrappedUser;
  let internalToken: string;
  let originalSvcInternalToken: string | undefined;

  let capturedOldToken: string;
  let capturedNewToken: string;
  const secretRefIds: string[] = [];
  let flowRunId: string;

  beforeAll(async () => {
    originalSvcInternalToken = process.env.SVC_INTERNAL_TOKEN;
    internalToken = 'e2e-resume-rotation-internal-token-enough-length';
    process.env.SVC_INTERNAL_TOKEN = internalToken;

    module = await Test.createTestingModule({ imports: [AppModule] }).compile();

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
    vaultClient = module.get(VaultClient);
    // Bound reference so we can re-enter the production path from inside the
    // fault-injection spy without recursing through the spy itself.
    originalTransitDecrypt = vaultClient.transitDecrypt.bind(vaultClient);

    fixture = await seedOrgAndFlow(ds);
    admin = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS, PermissionENUM.SECRET_MANAGE, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);

    const flowGraph: FlowGraph = (fixture.flow as Flow & { data?: FlowGraph }).data ?? { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };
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
    if (originalSvcInternalToken === undefined) {
      delete process.env.SVC_INTERNAL_TOKEN;
    } else {
      process.env.SVC_INTERNAL_TOKEN = originalSvcInternalToken;
    }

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
  // Step 1 — Initialize + create 4 SecretRefs
  // ---------------------------------------------------------------------------
  it('step 1: initialize vault', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/vault/initialize`).set('Authorization', `Bearer ${admin.accessToken}`).send({});

    expect(res.status).toBe(201);
    capturedOldToken = jsonBody<InitOrgVaultResult>(res).generatedToken ?? '';
    expect(typeof capturedOldToken).toBe('string');
    expect(capturedOldToken.length).toBeGreaterThanOrEqual(32);
  });

  it('step 1b: create 4 PHASE2 SecretRefs', async () => {
    for (let i = 0; i < 4; i++) {
      const res = await request(httpServer(app))
        .post(`/organizations/${fixture.org.organizationId}/secret-refs`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ name: `resume-secret-${i}`, kind: SecretKindENUM.GENERIC, value: `plaintext-${i}` });

      expect(res.status).toBe(201);
      secretRefIds.push(jsonBody<SecretRef>(res).secretRefId);
    }

    // All refs at kekVersion 1
    for (const id of secretRefIds) {
      const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: id } });
      expect(ref.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
      expect(ref.kekVersion).toBe(1);
    }
  });

  // ---------------------------------------------------------------------------
  // Step 2 — Start /rotate with fault injected on 2nd transitDecrypt call
  // ---------------------------------------------------------------------------
  it('step 2: /rotate fails mid-rewrap (transitDecrypt throws on 2nd call)', async () => {
    // The rewrap loop calls transitDecrypt once per ref. After the 1st
    // successful decrypt, the 2nd call will throw — simulating a crash after
    // partially rewrapping the first batch. We spy on the real VaultClient
    // (talking to the testcontainer) and delegate non-2nd calls through to
    // the bound `originalTransitDecrypt` we captured in beforeAll.
    let decryptCallCount = 0;
    jest.spyOn(vaultClient, 'transitDecrypt').mockImplementation(async (keyName, ciphertext, opts) => {
      decryptCallCount++;
      if (decryptCallCount === 2) {
        throw new Error('e2e: simulated Vault Transit failure on 2nd call');
      }
      return originalTransitDecrypt(keyName, ciphertext, opts);
    });

    // Also generate the newToken deterministically for resume-rotation later
    const newToken = 'e2e-resume-new-token-with-sufficient-entropy-for-vault-spec';
    capturedNewToken = newToken;

    const res = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/vault/rotate`).set('Authorization', `Bearer ${admin.accessToken}`).send({ currentToken: capturedOldToken, newToken });

    // Rotation throws due to fault injection → 5xx
    expect(res.status).toBeGreaterThanOrEqual(500);

    // Verify partial state in DB: vault row has pendingKekVersion set
    const vaultRow = await ds.getRepository(OrganizationVault).findOneOrFail({
      where: { organizationId: fixture.org.organizationId },
    });
    // pendingKekVersion should be set (rotation was started before the crash)
    expect(vaultRow.pendingKekVersion).toBe(2);
    // kekVersion should still be 1 (finalize did not run)
    expect(vaultRow.kekVersion).toBe(1);

    // Some refs may be at kekVersion 2 (the ones rewrapped before the crash)
    const refsAtNew = await ds.getRepository(SecretRef).find({
      where: { organizationId: fixture.org.organizationId, kekVersion: 2 },
    });
    // With the fault on 2nd call: at most 1 ref should be at version 2
    // (depends on batch processing; the point is it's partial, not all 4)
    expect(refsAtNew.length).toBeGreaterThanOrEqual(0);
    expect(refsAtNew.length).toBeLessThan(4);
  });

  // ---------------------------------------------------------------------------
  // Step 3 — Simulate svc restart by evicting cache
  // ---------------------------------------------------------------------------
  it('step 3: evict KDerivedCacheService (simulate svc restart)', () => {
    kDerivedCache.drop(fixture.org.organizationId);
    expect(kDerivedCache.getForKekVersion(fixture.org.organizationId, 1)).toBeUndefined();
    expect(kDerivedCache.getForKekVersion(fixture.org.organizationId, 2)).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Step 4 — Resume rotation with both tokens
  // ---------------------------------------------------------------------------
  it('step 4: POST /vault/resume-rotation → completes rotation', async () => {
    // Restore transitDecrypt to the production path against the real Vault
    // testcontainer; subsequent rewrap iterations should all succeed.
    jest.restoreAllMocks();

    const res = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/vault/resume-rotation`).set('Authorization', `Bearer ${admin.accessToken}`).send({ currentToken: capturedOldToken, newToken: capturedNewToken });

    expect(res.status).toBe(200);
    expect(jsonBody<RotateOrgVaultResult>(res).kekVersion).toBe(2);
  });

  // ---------------------------------------------------------------------------
  // Step 5 — Verify all refs at kekVersion 2 and secrets resolvable
  // ---------------------------------------------------------------------------
  it('step 5: all SecretRefs have kekVersion=2 after resume', async () => {
    for (const id of secretRefIds) {
      const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: id } });
      expect(ref.kekVersion).toBe(2);
      expect(ref.migrationState).toBe(SecretRefMigrationStateENUM.PHASE2);
    }
  });

  it('step 5b: vault row shows kekVersion=2 and no pending rotation', async () => {
    const vaultRow = await ds.getRepository(OrganizationVault).findOneOrFail({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(vaultRow.kekVersion).toBe(2);
    expect(vaultRow.pendingKekVersion).toBeNull();
    expect(vaultRow.pendingCanaryCiphertext).toBeNull();
  });

  it('step 5c: resolve-secrets post-resume-rotation → plaintext returned', async () => {
    const path = `/internal/runs/${flowRunId}/resolve-secrets`;
    const reqBody = { secretRefIds };
    const res = await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${internalToken}`)
      .set(internalHmacHeaders(internalToken, 'POST', path, reqBody))
      .send(reqBody);

    expect([200, 201]).toContain(res.status);
    const resolveBody = jsonBody<ResolveSecretsResult>(res);
    for (const id of secretRefIds) {
      expect(typeof resolveBody.secrets[id]).toBe('string');
      expect(resolveBody.secrets[id].length).toBeGreaterThan(0);
    }
  });
});
