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
    // W0.12 fix: the assist-config PATCH write path now calls secretRefService.create()
    // (Phase-aware) so the SecretRef is stored as PHASE2 ciphertext from the first write.
    const orgCfg = await ds.getRepository(AssistOrgConfig).findOne({
      where: { organizationId: fixture.org.organizationId },
    });
    expect(orgCfg?.apiKeySecretRefId).toBeTruthy();
    expect(orgCfg?.provider).toBe(AssistProviderENUM.ANTHROPIC);
    // Assert the row is already PHASE2 (not PHASE1 as it was pre-W0.12 fix).
    const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: orgCfg!.apiKeySecretRefId!, organizationId: fixture.org.organizationId } });
    expect(ref.migrationState).toBe('PHASE2');
    expect(ref.wrappedDek).toBeTruthy();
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

// ──────────────────────────────────────────────────────────────────────────────
// Suite C — W0.12 Phase-2 write-back regression (write side of XC-secrets-F1)
//
// Verifies that the TWO categories of raw vault.write() call sites that were
// bypassing SecretRefService now produce correctly-decryptable Phase-2 ciphertext.
//
// C(a) — OAuth token-refresh write-back round-trip
//   Simulates the connector OAuth token-refresh write-back path by calling
//   SecretRefService.update() directly (which is now what every materialise*
//   method calls instead of vault.write). Before the fix, vault.write() wrote
//   plaintext to KV; a subsequent secretRefService.resolve() on the Phase-2 row
//   would try to AES-GCM decrypt the plaintext → "wrong tag" error → credential
//   corrupted. After the fix, update() re-encrypts under the org's DEK+KEK chain
//   and resolve() decrypts cleanly.
//
// C(b) — Assist key update round-trip
//   Verifies that PATCH assist org config for an already-existing ORG_KEY
//   SecretRef updates it via secretRefService.update() (Phase-aware). Before
//   the fix the update path called vault.write() directly, leaving the row in
//   PHASE2 state while KV held plaintext → next resolve() decrypt failure.
//   After the fix the PATCH writes ciphertext and resolve() returns the updated
//   plaintext key.
// ──────────────────────────────────────────────────────────────────────────────

import { SecretRefService } from '../../src/secretRefs/services/secretRef.service.js';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';

const INITIAL_OAUTH_SECRET = JSON.stringify({ accessToken: 'initial-access-token', refreshToken: 'initial-refresh-token', accessTokenExpiresAt: 0 });
const REFRESHED_OAUTH_SECRET = JSON.stringify({ accessToken: 'refreshed-access-token', refreshToken: 'rotated-refresh-token', accessTokenExpiresAt: Date.now() + 3600_000 });

const INITIAL_ASSIST_KEY = 'sk-ant-w012-initial-1234';
const UPDATED_ASSIST_KEY = 'sk-ant-w012-updated-5678';

describeVault('W0.12 Suite C: Phase-2 SecretRef write-back round-trips (e2e)', () => {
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
      ],
      RoleENUM.ADMIN,
    );
  }, 90_000);

  afterAll(async () => {
    const orgId = fixture?.org?.organizationId;
    if (orgId) {
      await ds.query(`DELETE FROM secret_access_logs WHERE "organizationId" = $1`, [orgId]);
      await ds.getRepository(OrgVaultRecoveryShare).delete({ organizationId: orgId });
      await ds.getRepository(AssistOrgConfig).delete({ organizationId: orgId });
      await ds.getRepository(OrganizationVault).delete({ organizationId: orgId });
      await ds.getRepository(SecretRef).delete({ organizationId: orgId });
    }
    if (orgId) {
      await ds.query(`DELETE FROM secret_access_logs WHERE "organizationId" = $1`, [orgId]);
    }
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);
    if (admin) await deleteBootstrappedUser(ds, admin);
    await app.close();
  });

  it('C1: initialize org vault → Phase-2 ACTIVE', async () => {
    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/vault/initialize`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ recovery: { totalShares: 3, threshold: 2 } });
    expect(res.status).toBe(201);
    expect(jsonBody<{ status: string }>(res).status).toBe('ACTIVE');
  });

  // ── C(a): OAuth token-refresh write-back ──────────────────────────────────

  it('C2(a): secretRefService.create() stores Phase-2 ciphertext for initial OAuth secret', async () => {
    // Simulate connector instance creation in a Phase-2 org.
    const secretRefSvc = app.get(SecretRefService);
    const created = await secretRefSvc.create(
      fixture.org.organizationId,
      { name: 'c-suite-oauth-creds', kind: SecretKindENUM.GENERIC, value: INITIAL_OAUTH_SECRET },
      admin.user.userId,
    );

    // Row must be PHASE2 ciphertext, not plaintext.
    expect(created.migrationState).toBe('PHASE2');
    expect(created.wrappedDek).toBeTruthy();

    // Resolve immediately to verify initial value round-trips.
    const resolved = await secretRefSvc.resolve(fixture.org.organizationId, created.secretRefId, 'e2e-test');
    expect(resolved).toBe(INITIAL_OAUTH_SECRET);

    // Stash the secretRefId for the update step.
    (fixture as unknown as Record<string, unknown>)['c2aSecretRefId'] = created.secretRefId;
  });

  it('C2(b): secretRefService.update() re-encrypts under Phase-2 DEK (simulates OAuth refresh write-back)', async () => {
    // This is the exact call path that all six materialise*OAuth2 methods now use
    // instead of the raw vault.write() they had before W0.12.
    //
    // BEFORE the fix: vault.write() wrote plaintext to KV while the row still had
    // migrationState=PHASE2 + wrappedDek. The next resolve() tried to AES-GCM
    // decrypt the plaintext → "wrong tag" error.
    //
    // AFTER the fix: update() calls createPhase2() crypto path, writes ciphertext
    // to KV, updates wrappedDek + kekVersion on the row. resolve() decrypts cleanly
    // and returns the new token JSON.
    const secretRefSvc = app.get(SecretRefService);
    const secretRefId = (fixture as unknown as Record<string, unknown>)['c2aSecretRefId'] as string;

    await secretRefSvc.update(
      fixture.org.organizationId,
      secretRefId,
      { value: REFRESHED_OAUTH_SECRET },
      'system-oauth-refresh',
    );

    // resolve() MUST return the UPDATED token — not the initial one, and not a
    // decrypt failure (the pre-W0.12 bug was a ConflictException / wrong-tag error).
    const resolved = await secretRefSvc.resolve(fixture.org.organizationId, secretRefId, 'e2e-test');
    expect(resolved).toBe(REFRESHED_OAUTH_SECRET);

    // The row must still be PHASE2 with a valid wrappedDek.
    const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId, organizationId: fixture.org.organizationId } });
    expect(ref.migrationState).toBe('PHASE2');
    expect(ref.wrappedDek).toBeTruthy();
  });

  // ── C(b): Assist key update write-back ────────────────────────────────────

  it('C3(a): PATCH assist org config — initial ORG_KEY stores Phase-2 ciphertext (W0.12 create path)', async () => {
    const res = await request(httpServer(app))
      .patch(`/organizations/${fixture.org.organizationId}/assist-config`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        mode: AssistModeENUM.ORG_KEY,
        provider: AssistProviderENUM.ANTHROPIC,
        modelId: 'claude-sonnet-4-6',
        apiKey: INITIAL_ASSIST_KEY,
      });
    expect(res.status).toBe(200);

    // W0.12 fix: secretRefService.create() is now used — row must be PHASE2.
    const orgCfg = await ds.getRepository(AssistOrgConfig).findOneOrFail({ where: { organizationId: fixture.org.organizationId } });
    expect(orgCfg.apiKeySecretRefId).toBeTruthy();
    const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: orgCfg.apiKeySecretRefId!, organizationId: fixture.org.organizationId } });
    expect(ref.migrationState).toBe('PHASE2');
    expect(ref.wrappedDek).toBeTruthy();

    // resolveForOrg must return the initial key cleanly.
    const assistSvc = app.get(AssistConfigService);
    const result = await assistSvc.resolveForOrg(fixture.org.organizationId);
    expect(result.status).toBe('OK');
    if (result.status === 'OK') {
      expect(result.apiKey).toBe(INITIAL_ASSIST_KEY);
    }
  });

  it('C3(b): PATCH assist org config again — update path re-encrypts under Phase-2 DEK (W0.12 update path)', async () => {
    // BEFORE the fix: the update path (secretRef already exists) called vault.write()
    // directly, writing plaintext to KV. The row migrationState=PHASE2 + wrappedDek
    // remained unchanged. The next resolveForOrg() tried to AES-GCM decrypt the
    // plaintext → wrong-tag decrypt failure → assist completely broken for the org.
    //
    // AFTER the fix: secretRefService.update() is called, which takes the Phase-2
    // branch, re-encrypts the new key under a fresh DEK, updates wrappedDek.
    const res = await request(httpServer(app))
      .patch(`/organizations/${fixture.org.organizationId}/assist-config`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ apiKey: UPDATED_ASSIST_KEY });
    expect(res.status).toBe(200);

    // Row must still be PHASE2.
    const orgCfg = await ds.getRepository(AssistOrgConfig).findOneOrFail({ where: { organizationId: fixture.org.organizationId } });
    const ref = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: orgCfg.apiKeySecretRefId!, organizationId: fixture.org.organizationId } });
    expect(ref.migrationState).toBe('PHASE2');
    expect(ref.wrappedDek).toBeTruthy();

    // resolveForOrg MUST return the UPDATED key, not the initial key, and not a
    // decrypt error (the pre-W0.12 symptom was a ConflictException / wrong-tag error).
    const assistSvc = app.get(AssistConfigService);
    const result = await assistSvc.resolveForOrg(fixture.org.organizationId);
    expect(result.status).toBe('OK');
    if (result.status === 'OK') {
      expect(result.apiKey).toBe(UPDATED_ASSIST_KEY);
    }
  });
});
