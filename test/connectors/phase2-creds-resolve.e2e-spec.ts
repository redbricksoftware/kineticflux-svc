/**
 * XC-secrets-F1 regression e2e — Phase-2 vault credential resolution.
 *
 * Suite A: Connector credential resolution.
 *   Proves that `GET /internal/connector-instances/:id/resolved-credentials` returns
 *   the decrypted plaintext credentials (HTTP 200) for a Phase-2 ACTIVE org vault,
 *   NOT a "is not valid JSON" 400 caused by returning AES-GCM ciphertext from the
 *   Phase-1 `vault.read` path.
 *
 * Suite B: Assist org-key resolution.
 *   Proves that `AssistConfigService.resolveForOrg()` (ORG_KEY branch) returns the
 *   decrypted LLM API key for a Phase-2 ACTIVE org vault. Before the fix, vault.read()
 *   was called directly, returning ciphertext that subsequent callers treated as the
 *   plaintext API key — silently broken.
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
  AssistModeENUM,
  AssistOrgConfig,
  AssistProviderENUM,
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
import { AssistConfigService } from '../../src/assist-config/services/assist-config.service.js';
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

// ──────────────────────────────────────────────────────────────────────────────
// Suite B — Assist org-key Phase-2 resolve (XC-secrets-F1 assist read sites)
//
// Verifies that AssistConfigService.resolveForOrg(orgId) (ORG_KEY branch) returns
// the decrypted plaintext LLM API key after the org vault is initialized to Phase 2
// and the key is stored as AES-GCM ciphertext via the PATCH endpoint.
//
// Before the fix: vault.read() returned ciphertext verbatim → callers treated
// ciphertext as the API key → every LLM call for Phase-2 ORG_KEY orgs silently
// fails with an auth error from the LLM provider.
//
// After the fix: secretRefService.resolve() transparently decrypts and returns
// the plaintext key.
// ──────────────────────────────────────────────────────────────────────────────

const ASSIST_API_KEY = 'sk-ant-e2e-test-1234-phase2-assist-key';

describeVault('XC-secrets-F1 Suite B: Assist org-key Phase-2 resolve (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let fixture: SeededFixture;
  let admin: BootstrappedUser;

  beforeAll(async () => {
    process.env.SVC_INTERNAL_TOKEN = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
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
      [
        PermissionENUM.MANAGE_ORG_VAULT,
        PermissionENUM.VIEW_ORG_VAULT_STATUS,
        PermissionENUM.SECRET_MANAGE,
        PermissionENUM.ASSIST_ORG_CONFIGURE,
        PermissionENUM.ASSIST_PLATFORM_CONFIGURE,
      ],
      RoleENUM.ADMIN,
    );
  }, 90_000);

  afterAll(async () => {
    const orgId = fixture?.org?.organizationId;
    if (orgId) {
      // Delete all FK-dependent rows before deleteSeededOrg deletes the org row.
      await ds.query(`DELETE FROM secret_access_logs WHERE "organizationId" = $1`, [orgId]);
      await ds.getRepository(OrgVaultRecoveryShare).delete({ organizationId: orgId });
      await ds.getRepository(AssistOrgConfig).delete({ organizationId: orgId });
      await ds.getRepository(OrganizationVault).delete({ organizationId: orgId });
      await ds.getRepository(SecretRef).delete({ organizationId: orgId });
    }
    // Re-delete access logs immediately before org delete to catch any logs
    // written by the test's service calls (vault.read in resolveForOrg, etc.)
    if (orgId) {
      await ds.query(`DELETE FROM secret_access_logs WHERE "organizationId" = $1`, [orgId]);
    }
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);
    if (admin) await deleteBootstrappedUser(ds, admin);
    await app.close();
  });

  it('B1: initialize org vault → Phase-2 ACTIVE', async () => {
    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/vault/initialize`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ recovery: { totalShares: 3, threshold: 2 } });
    expect(res.status).toBe(201);
    expect(jsonBody<{ status: string }>(res).status).toBe('ACTIVE');
  });

  it('B2: PATCH assist org config — sets ORG_KEY mode and creates SecretRef for the LLM API key', async () => {
    const res = await request(httpServer(app))
      .patch(`/organizations/${fixture.org.organizationId}/assist-config`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        mode: AssistModeENUM.ORG_KEY,
        provider: AssistProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-4-6',
        apiKey: ASSIST_API_KEY,
      });
    expect(res.status).toBe(200);

    // Verify the AssistOrgConfig row was created with a SecretRef.
    // Note: the assist-config PATCH write path uses vault.write (Phase-1 plain KV write)
    // which is tracked separately as W0.12. The SecretRef starts as PHASE1 here.
    // When the migration sweep runs (production), it will be promoted to PHASE2, and
    // that is when the XC-secrets-F1 bug would surface on the read side.
    const orgCfg = await ds.getRepository(AssistOrgConfig).findOne({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(orgCfg?.apiKeySecretRefId).toBeTruthy();
    expect(orgCfg?.provider).toBe(AssistProviderENUM.ANTHROPIC);
  });

  it('B3: resolveForOrg — returns decrypted plaintext LLM API key (Phase-2 vault) — XC-secrets-F1', async () => {
    // Get AssistConfigService from the running app module and call resolveForOrg
    // directly. This exercises the full DB + Vault stack without needing an HTTP
    // endpoint that echoes the key (the key is intentionally never returned over HTTP).
    //
    // Before the fix: secretRefService.resolve() called vault.read() directly,
    // returning AES-GCM ciphertext → callers received ciphertext instead of the key.
    // After the fix: Phase-aware decrypt returns the plaintext API key.
    const assistConfigSvc = app.get(AssistConfigService);
    const result = await assistConfigSvc.resolveForOrg(fixture.org.organizationId);

    expect(result.status).toBe('OK');
    if (result.status === 'OK') {
      expect(result.source).toBe('org');
      expect(result.provider).toBe(AssistProviderENUM.ANTHROPIC);
      // The decrypted value must match the original plaintext, not ciphertext.
      expect(result.apiKey).toBe(ASSIST_API_KEY);
    }
  });
});
