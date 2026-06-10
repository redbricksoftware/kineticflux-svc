/**
 * XC-secrets-F1 regression e2e — Phase-2 vault connector credential resolution.
 *
 * Proves that `GET /internal/connector-instances/:id/resolved-credentials` returns
 * the decrypted plaintext credentials (HTTP 200) for a Phase-2 ACTIVE org vault,
 * NOT a "is not valid JSON" 400 caused by returning AES-GCM ciphertext from the
 * Phase-1 `vault.read` path.
 *
 * Test flow:
 *   1. Boot AppModule against the real Vault testcontainer (started in globalSetup).
 *   2. Seed an org + flow; initialize its vault (Phase-2 ACTIVE).
 *   3. Create a Slack connector instance with botToken credentials. Because the
 *      org vault is ACTIVE, `secretRefService.create` routes to `createPhase2`,
 *      storing AES-GCM ciphertext — NOT plaintext — in Vault KV.
 *   4. Seed a FlowRun owned by the org (required by the run-as-anchor IDOR guard).
 *   5. Call `GET /internal/connector-instances/:id/resolved-credentials` with the
 *      `X-KF-Run-Id` header.
 *   6. Assert 200 and that the response contains the decrypted `botToken`.
 *
 * Before the fix this test returns 400 "Vault secret for ConnectorInstance … is not
 * valid JSON" because `connectorInstanceInternal.service.ts` called `vault.read`
 * directly, returning ciphertext that `JSON.parse` rejects.
 *
 * Skips cleanly when `KF_E2E_VAULT=skip` (Docker unavailable).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import {
  ConnectorAuthTypeENUM,
  ConnectorInstance,
  FlowRun,
  OrganizationVault,
  OrgVaultRecoveryShare,
  PermissionENUM,
  RoleENUM,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  SecretAccessLog,
  SecretRef,
} from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';
import { isVaultE2EEnabled } from '../helpers/vaultTestcontainer.js';
import { jsonBody, httpServer, internalHmacHeaders } from '../helpers/http.js';

const describeVault = isVaultE2EEnabled() ? describe : describe.skip;

const INTERNAL_TOKEN = 'e2e-xc-secrets-f1-internal-token-long-enough-for-hmac';
const BOT_TOKEN_VALUE = 'xoxb-e2e-test-bot-token-12345';

describeVault('XC-secrets-F1: Phase-2 vault connector credential resolution (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let fixture: SeededFixture;
  let admin: BootstrappedUser;

  /** The Slack connector instance id created in step 3. */
  let instanceId: string;
  /** The flow run id seeded for the IDOR guard. */
  let flowRunId: string;

  beforeAll(async () => {
    process.env.SVC_INTERNAL_TOKEN = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    // Install rawBody capture so InternalRunnerGuard can verify the v2 HMAC body-binding.
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    fixture = await seedOrgAndFlow(ds);
    admin = await bootstrapTestUser(
      ds,
      fixture.org.organizationId,
      jwt,
      [PermissionENUM.MANAGE_ORG_VAULT, PermissionENUM.VIEW_ORG_VAULT_STATUS, PermissionENUM.SECRET_MANAGE, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.CONNECTOR_MANAGE],
      RoleENUM.ADMIN,
    );
  }, 90_000);

  afterAll(async () => {
    const orgId = fixture?.org?.organizationId;
    if (orgId) {
      // FK order: access_logs → recovery_shares → org_vault → flow_runs →
      // connector_instances → secret_refs → then deleteSeededOrg handles the rest.
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
      await ds.getRepository(OrgVaultRecoveryShare).delete({ organizationId: orgId });
      await ds.getRepository(OrganizationVault).delete({ organizationId: orgId });
      await ds.getRepository(FlowRun).delete({ organizationId: orgId });
      await ds.getRepository(ConnectorInstance).delete({ organizationId: orgId });
      await ds.getRepository(SecretRef).delete({ organizationId: orgId });
    }
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);
    if (admin) await deleteBootstrappedUser(ds, admin);
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Step 1 — Initialize vault → Phase-2 ACTIVE
  // ---------------------------------------------------------------------------
  it('step 1: initialize org vault → ACTIVE (Phase 2)', async () => {
    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/vault/initialize`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ recovery: { totalShares: 3, threshold: 2 } });

    expect(res.status).toBe(201);
    const body = jsonBody<{ status: string; generatedToken: string }>(res);
    expect(body.status).toBe('ACTIVE');
    expect(typeof body.generatedToken).toBe('string');
  });

  // ---------------------------------------------------------------------------
  // Step 2 — Create a Slack connector instance (Phase-2 org → creds stored as
  //          AES-GCM ciphertext, NOT plaintext)
  // ---------------------------------------------------------------------------
  it('step 2: create Slack connector instance — SecretRef written as Phase-2 ciphertext', async () => {
    // Slack is seeded at boot; look it up by vendor.
    const slackConnector = await ds.query(`SELECT "connectorId" FROM connectors WHERE vendor = 'slack' LIMIT 1`);
    expect(slackConnector).toHaveLength(1);
    const connectorId = slackConnector[0].connectorId as string;

    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/connectors`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        connectorId,
        name: 'E2E Slack Phase-2 Test',
        authType: ConnectorAuthTypeENUM.BOT_TOKEN,
        credsJson: { botToken: BOT_TOKEN_VALUE },
        environment: 'PRODUCTION',
      });

    expect(res.status).toBe(201);
    const body = jsonBody<{ connectorInstanceId: string; secretRefId: string }>(res);
    expect(body.connectorInstanceId).toBeTruthy();
    expect(body.secretRefId).toBeTruthy();
    instanceId = body.connectorInstanceId;

    // Verify the SecretRef was stored as Phase-2 ciphertext.
    const ref = await ds.getRepository(SecretRef).findOneOrFail({
      where: { secretRefId: body.secretRefId, organizationId: fixture.org.organizationId },
    });
    expect(ref.migrationState).toBe('PHASE2');
    expect(ref.wrappedDek).toBeTruthy();
  });

  // ---------------------------------------------------------------------------
  // Step 3 — Seed a FlowRun (required by the run-as-anchor IDOR guard)
  // ---------------------------------------------------------------------------
  it('step 3: seed a FlowRun for IDOR anchor', async () => {
    const saved = await ds.getRepository(FlowRun).save(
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
        flowSnapshot: {},
      }),
    );
    flowRunId = saved.flowRunId;
    expect(flowRunId).toBeTruthy();
  });

  // ---------------------------------------------------------------------------
  // Step 4 — GET /internal/connector-instances/:id/resolved-credentials
  //
  // BEFORE the fix: returns 400 "Vault secret for ConnectorInstance … is not valid
  // JSON" because vault.read() returned AES-GCM ciphertext that JSON.parse rejects.
  //
  // AFTER the fix: returns 200 with the decrypted botToken.
  // ---------------------------------------------------------------------------
  it('step 4: GET resolved-credentials — returns 200 with decrypted botToken (Phase-2 vault)', async () => {
    const path = `/internal/connector-instances/${instanceId}/resolved-credentials`;
    const res = await request(httpServer(app))
      .get(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set({
        ...internalHmacHeaders(INTERNAL_TOKEN, 'GET', path),
        'x-kf-run-id': flowRunId,
      });

    // Before the fix this is 400 "Vault secret … is not valid JSON".
    expect(res.status).toBe(200);
    const body = jsonBody<{ authType: string; creds: { botToken?: string } }>(res);
    expect(body.authType).toBe(ConnectorAuthTypeENUM.BOT_TOKEN);
    expect(body.creds.botToken).toBe(BOT_TOKEN_VALUE);
  });
});
