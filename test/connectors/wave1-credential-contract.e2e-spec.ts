/**
 * Wave 1 credential-contract gate — cross-package e2e.
 *
 * WHY THIS SPEC EXISTS
 * --------------------
 * Runner unit tests mock the resolver; svc unit tests mock ALL_MANIFESTS.
 * Neither proves that svc, seeded with the REAL runner credential schemas,
 * stores the secret under the correct field key and resolves the exact
 * envelope the runner expects. This suite closes that gap.
 *
 * The 8 vendors below cover the Wave-1 fix patterns:
 *   A  — aws-sns        (AWS_SNS authType, 3-field merged envelope)
 *   B  — cloudflare     (API_KEY, renamed apiKey — was apiToken; THE key rename gate)
 *   C  — typeform       (API_KEY, renamed apiKey — was accessToken)
 *   D1 — trello         (API_KEY, two-secret: apiKey + token, generic arm drops token)
 *   D2 — copper         (API_KEY, apiKey vault + email metadata merge)
 *   D3 — connectwise    (API_KEY, 5-field vault+metadata + SSRF guard on siteUrl)
 *   B2 — contentful     (API_KEY, dedicated arm; accessToken KEPT; spaceId metadata)
 *   E  — aws-dynamodb   (AWS_ACCESS_KEY, no queueUrl — proves the SQS guard is conditional)
 *
 * RESOLVE PATH CHOSEN
 * -------------------
 * We use `GET /internal/connector-instances/:id/resolved-credentials` with the
 * v2 HMAC headers and `x-kf-run-id` (binding to a seeded FlowRun). This is the
 * PRODUCTION path the runner uses — same guard, same transport, same materialise
 * call — so a drift caught here means a real runner failure. Calling the internal
 * service method directly would be lighter but would not catch guard regressions.
 *
 * The app is started with `app.listen(0)` (not strictly needed for supertest's
 * in-process server, but matches the credentialFlow template's pattern and
 * ensures the internal endpoints are fully registered). bodyParser is replaced
 * with rawBody capture so InternalRunnerGuard can verify the v2 HMAC.
 *
 * HOW TO RUN
 * ----------
 *   npm run test:e2e -- test/connectors/wave1-credential-contract
 *
 * This uses the svc e2e npm script which sets NODE_ENV=test + DB_NAME +
 * DB_READ_NAME to the test DB — never run via a hand-crafted jest invocation.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import {
  Connector,
  ConnectorAuthTypeENUM,
  ConnectorEnvironmentENUM,
  ConnectorInstance,
  CredentialTestStatusENUM,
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
import { ConnectorRegistryService } from '../../src/connectors/services/connectorRegistry.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';
import { jsonBody, httpServer, internalHmacHeaders } from '../helpers/http.js';

// Unique token per suite — avoids cross-suite collisions when running all e2e tests.
const INTERNAL_TOKEN = 'e2e-wave1-cred-contract-internal-token-long-enough';

/**
 * Override `validateAndRun` so every credential-test returns VERIFIED without
 * hitting any real vendor API. All other registry methods (getSchema, tryGetSchema,
 * vendors, entries) keep their real behaviour — the credential-create path and the
 * resolve path both depend on the real schema to split vault vs metadata fields and
 * to build the correct envelope shape.
 */
class StubVerifiedConnectorRegistryService extends ConnectorRegistryService {
  validateAndRun(_vendor: string, _fields: Record<string, unknown>) {
    return Promise.resolve({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 });
  }
}

/** Helper — look up a seeded Connector by vendor and return its connectorId. */
async function connectorIdByVendor(ds: DataSource, vendor: string): Promise<string> {
  const row = await ds.getRepository(Connector).findOneOrFail({ where: { vendor } });
  return row.connectorId;
}

/**
 * Helper — POST /organizations/:orgId/connectors and return the created
 * connectorInstanceId. Expects a 201 and throws if the request fails.
 */
async function createInstance(
  app: INestApplication,
  orgId: string,
  token: string,
  payload: {
    connectorId: string;
    name: string;
    credsJson: Record<string, unknown>;
    authType?: ConnectorAuthTypeENUM;
  },
): Promise<string> {
  const res = await request(httpServer(app))
    .post(`/organizations/${orgId}/connectors`)
    .set('Authorization', `Bearer ${token}`)
    .send({
      ...payload,
      environment: ConnectorEnvironmentENUM.PRODUCTION,
    });

  if (res.status !== 201) {
    throw new Error(`createInstance failed for ${payload.name}: HTTP ${res.status} — ${JSON.stringify(res.body)}`);
  }
  const body = jsonBody<{ connectorInstanceId: string }>(res);
  return body.connectorInstanceId;
}

/**
 * Helper — GET /internal/connector-instances/:id/resolved-credentials
 * with the v2 HMAC headers and the run-id anchor.
 * Returns the raw response so callers can assert both status and body.
 */
async function resolveCredentials(app: INestApplication, instanceId: string, flowRunId: string) {
  const path = `/internal/connector-instances/${instanceId}/resolved-credentials`;
  return request(httpServer(app))
    .get(path)
    .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
    .set({
      ...internalHmacHeaders(INTERNAL_TOKEN, 'GET', path),
      'x-kf-run-id': flowRunId,
    });
}

describe('Wave-1 credential-contract gate (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let fixture: SeededFixture;
  let admin: BootstrappedUser;

  /** A FlowRun row that anchors every /internal resolved-credentials request. */
  let flowRunId: string;

  beforeAll(async () => {
    process.env.SVC_INTERNAL_TOKEN = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConnectorRegistryService)
      .useClass(StubVerifiedConnectorRegistryService)
      .compile();

    // bodyParser: false + rawBody capture so InternalRunnerGuard can verify the
    // v2 HMAC body-binding (same pattern as phase2-creds-resolve.e2e-spec.ts).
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
    admin = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.CONNECTOR_MANAGE], RoleENUM.ADMIN);

    // Seed one FlowRun to satisfy the run-as-anchor IDOR guard on every
    // /internal/connector-instances/:id/resolved-credentials call.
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
        flowSnapshot: {},
      }),
    );
    flowRunId = savedRun.flowRunId;
  }, 90_000);

  afterAll(async () => {
    const orgId = fixture?.org?.organizationId;
    if (orgId) {
      // FK-aware teardown — mirrors credentialFlow.e2e-spec.ts order.
      // secret_access_logs before org (FK on organizationId).
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
      await ds.getRepository(OrgVaultRecoveryShare).delete({ organizationId: orgId });
      await ds.getRepository(OrganizationVault).delete({ organizationId: orgId });
      await ds.getRepository(FlowRun).delete({ organizationId: orgId });
      // connector_instances RESTRICT on secret_refs → delete instances first.
      await ds.getRepository(ConnectorInstance).delete({ organizationId: orgId });
      await ds.getRepository(SecretRef).delete({ organizationId: orgId });
    }
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);
    if (admin) await deleteBootstrappedUser(ds, admin);
    await app?.close();
  });

  // ---------------------------------------------------------------------------
  // Pattern A — aws-sns (AWS_SNS authType, 3-field merged envelope)
  //
  // accessKeyId + region are text-typed (→ metadata); secretAccessKey is
  // password-typed (→ Vault). Resolver merges both into { accessKeyId,
  // secretAccessKey, region }.
  // ---------------------------------------------------------------------------
  describe('Pattern A — aws-sns: AWS_SNS resolved envelope', () => {
    it('resolves { authType: AWS_SNS, creds: { accessKeyId, secretAccessKey, region } }', async () => {
      const connectorId = await connectorIdByVendor(ds, 'aws-sns');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E AWS SNS Wave-1',
        credsJson: {
          // type=text → metadata
          // Must match ^AKIA[0-9A-Z]{16}$ (AwsSnsCredentialsDTO @Matches)
          accessKeyId: 'AKIAWAVE1SNSTESTKEY1',
          region: 'us-east-1',
          // type=password → Vault
          // Must be 40-64 chars (AwsSnsCredentialsDTO @Length(40, 64))
          secretAccessKey: 'e2eWave1SnsSecretAccessKey000000000000000',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.AWS_SNS);
      expect(body.creds).toEqual({
        accessKeyId: 'AKIAWAVE1SNSTESTKEY1',
        secretAccessKey: 'e2eWave1SnsSecretAccessKey000000000000000',
        region: 'us-east-1',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern B — cloudflare (API_KEY, renamed field key: apiKey, was apiToken)
  //
  // THE KEY GATE for the rename pattern. The runner schema field key is `apiKey`.
  // If the svc seed still uses `apiToken` (stale pin), the POST will accept
  // `apiToken` but the resolve will throw "missing apiKey" — caught here.
  // Conversely, if the POST rejects `apiKey` with a 400, the pin bump is broken.
  //
  // apiKey is password-typed (→ Vault). Single-field generic API_KEY arm.
  // ---------------------------------------------------------------------------
  describe('Pattern B — cloudflare: apiKey rename gate', () => {
    it('accepts credsJson { apiKey } (not apiToken) and resolves { authType: API_KEY, creds: { apiKey } }', async () => {
      const connectorId = await connectorIdByVendor(ds, 'cloudflare');

      // DELIBERATELY use field key `apiKey` (the renamed key).
      // If the seeded schema still uses `apiToken`, this POST will 400.
      // That would be a Wave-1 gate failure.
      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E Cloudflare Wave-1',
        credsJson: {
          apiKey: 'e2e-wave1-cloudflare-api-key-value',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      // The resolved creds MUST contain `apiKey`, not `apiToken`.
      // If the Vault stored it under `apiToken` and the resolve reads `parsed.apiKey`,
      // the materialiseApiKey check throws — that is the drift this gate catches.
      expect(body.creds).toEqual({ apiKey: 'e2e-wave1-cloudflare-api-key-value' });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern C — typeform (API_KEY, renamed field key: apiKey, was accessToken)
  //
  // Same rename pattern as cloudflare but for a different vendor. Both apiKey
  // and accessToken are common names; the runner schema uses `apiKey`.
  // ---------------------------------------------------------------------------
  describe('Pattern C — typeform: apiKey rename gate (was accessToken)', () => {
    it('accepts credsJson { apiKey } and resolves { authType: API_KEY, creds: { apiKey } }', async () => {
      const connectorId = await connectorIdByVendor(ds, 'typeform');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E Typeform Wave-1',
        credsJson: {
          apiKey: 'e2e-wave1-typeform-personal-access-token',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect(body.creds).toEqual({ apiKey: 'e2e-wave1-typeform-personal-access-token' });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern D1 — trello (API_KEY, two-secret: apiKey + token)
  //
  // Both apiKey and token are password-typed (→ Vault). The GENERIC API_KEY
  // arm (materialiseApiKey) reads only `parsed.apiKey` and drops `token`.
  // The Wave-1 fix added a dedicated materialiseTrello arm that reads both.
  // Assert `token` IS present in the resolved creds.
  // ---------------------------------------------------------------------------
  describe('Pattern D1 — trello: two-secret apiKey + token', () => {
    it('resolves { authType: API_KEY, creds: { apiKey, token } } — token must not be dropped', async () => {
      const connectorId = await connectorIdByVendor(ds, 'trello');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E Trello Wave-1',
        credsJson: {
          // Both are password-typed → both go to Vault.
          apiKey: 'e2e-wave1-trello-api-key',
          token: 'e2e-wave1-trello-token-value',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      // `token` MUST be present — if the generic arm is used instead of
      // materialiseTrello, `token` will be absent and this assertion fails.
      expect(body.creds).toEqual({
        apiKey: 'e2e-wave1-trello-api-key',
        token: 'e2e-wave1-trello-token-value',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern D2 — copper (API_KEY, apiKey vault + email metadata merge)
  //
  // apiKey is password-typed (→ Vault); email is text-typed (→ metadata).
  // The generic arm drops email. The Wave-1 fix added materialiseCopper which
  // merges metadata into the envelope.
  // Assert `email` IS present in the resolved creds.
  // ---------------------------------------------------------------------------
  describe('Pattern D2 — copper: apiKey vault + email metadata merge', () => {
    it('resolves { authType: API_KEY, creds: { apiKey, email } } — email must not be dropped', async () => {
      const connectorId = await connectorIdByVendor(ds, 'copper');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E Copper Wave-1',
        credsJson: {
          apiKey: 'e2e-wave1-copper-api-key',
          // type=text → metadata (non-secret)
          email: 'e2e-wave1@example.com',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      // `email` MUST be present — if the generic arm is used, email is dropped
      // and the runner's X-PW-UserEmail header cannot be set.
      expect(body.creds).toEqual({
        apiKey: 'e2e-wave1-copper-api-key',
        email: 'e2e-wave1@example.com',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern D3 — connectwise (API_KEY, 5-field vault+metadata + SSRF guard)
  //
  // Vault fields (password): clientId, publicKey, privateKey.
  // Metadata fields (text): companyId, siteUrl.
  //
  // siteUrl SSRF guard (HOST validation at svc validate time) accepts public-
  // looking bare hostnames. We use `api-na.myconnectwise.net` — a real ConnectWise
  // NA cloud endpoint — which passes the guard since it is a public hostname.
  // ---------------------------------------------------------------------------
  describe('Pattern D3 — connectwise: 5-field vault+metadata + SSRF guard accepts public siteUrl', () => {
    it('resolves { authType: API_KEY, creds: { clientId, companyId, publicKey, privateKey, siteUrl } }', async () => {
      const connectorId = await connectorIdByVendor(ds, 'connectwise');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E ConnectWise Wave-1',
        credsJson: {
          // type=password → Vault
          clientId: 'e2e-wave1-cw-client-id',
          publicKey: 'e2e-wave1-cw-public-key',
          privateKey: 'e2e-wave1-cw-private-key',
          // type=text → metadata
          companyId: 'e2e-wave1-company',
          siteUrl: 'api-na.myconnectwise.net',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect(body.creds).toEqual({
        clientId: 'e2e-wave1-cw-client-id',
        companyId: 'e2e-wave1-company',
        publicKey: 'e2e-wave1-cw-public-key',
        privateKey: 'e2e-wave1-cw-private-key',
        siteUrl: 'api-na.myconnectwise.net',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern B2 — contentful (API_KEY, dedicated arm, accessToken KEPT, spaceId metadata)
  //
  // Contentful KEEPS `accessToken` as the field key (it was not renamed).
  // accessToken is password-typed (→ Vault); spaceId is text-typed (→ metadata).
  // The dedicated materialiseContentful arm merges both. The generic arm drops spaceId.
  // Assert `spaceId` IS present and the key is `accessToken` (not renamed).
  // ---------------------------------------------------------------------------
  describe('Pattern B2 — contentful: dedicated arm, accessToken kept, spaceId metadata', () => {
    it('resolves { authType: API_KEY, creds: { accessToken, spaceId } } — spaceId must not be dropped', async () => {
      const connectorId = await connectorIdByVendor(ds, 'contentful');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E Contentful Wave-1',
        credsJson: {
          accessToken: 'e2e-wave1-contentful-access-token',
          // type=text → metadata
          spaceId: 'e2e-wave1-space-id',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      // The field key is `accessToken` (not apiKey — contentful was NOT renamed).
      // spaceId MUST be present — it's required for the runner's CDA API call.
      expect(body.creds).toEqual({
        accessToken: 'e2e-wave1-contentful-access-token',
        spaceId: 'e2e-wave1-space-id',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern E — aws-dynamodb (AWS_ACCESS_KEY, no queueUrl in envelope)
  //
  // aws-dynamodb uses the shared AWS_ACCESS_KEY authType. The SQS vendor also
  // uses AWS_ACCESS_KEY but ADDS queueUrl to the envelope. The materialise method
  // gates queueUrl on `vendor === 'sqs'` so non-SQS vendors receive a clean 3-field
  // envelope.
  //
  // BEFORE Wave 1: the materialise method threw "metadata.queueUrl is missing" for
  // non-SQS vendors because queueUrl was unconditionally required.
  //
  // Assert NO queueUrl key in the resolved creds.
  // ---------------------------------------------------------------------------
  describe('Pattern E — aws-dynamodb: AWS_ACCESS_KEY without queueUrl', () => {
    it('resolves { authType: AWS_ACCESS_KEY, creds: { accessKeyId, secretAccessKey, region } } with NO queueUrl', async () => {
      const connectorId = await connectorIdByVendor(ds, 'aws-dynamodb');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E DynamoDB Wave-1',
        credsJson: {
          // type=text → metadata
          // Must match ^[A-Z0-9]{16,128}$ (AwsAccessKeyCredentialsDTO @Matches, skipMissingProperties)
          accessKeyId: 'AKIAWAVE1DYNAMO0001',
          region: 'us-west-2',
          // type=password → Vault
          // Must be 16-256 chars (AwsAccessKeyCredentialsDTO @Length, skipMissingProperties)
          secretAccessKey: 'e2eWave1DynamoDBSecretKey0000000000000000',
          // queueUrl intentionally OMITTED — not in aws-dynamodb schema; must not appear in resolved creds
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.AWS_ACCESS_KEY);
      // queueUrl MUST NOT be present — its presence would indicate a regression
      // where the SQS-only arm is applied to all AWS_ACCESS_KEY vendors.
      expect(body.creds).not.toHaveProperty('queueUrl');
      expect(body.creds).toEqual({
        accessKeyId: 'AKIAWAVE1DYNAMO0001',
        secretAccessKey: 'e2eWave1DynamoDBSecretKey0000000000000000',
        region: 'us-west-2',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern W3.zz-F1 — bitly (API_KEY, single-field generic arm, apiKey)
  //
  // bitly uses the generic materialiseApiKey arm — the single password-typed
  // field is stored in Vault under `apiKey`. The generic arm reads `parsed.apiKey`
  // directly. This test locks the field key so a future rename doesn't silently
  // drop access to the field.
  // ---------------------------------------------------------------------------
  describe('Pattern W3.zz-F1 — bitly: single-field API_KEY { apiKey }', () => {
    it('resolves { authType: API_KEY, creds: { apiKey } }', async () => {
      const connectorId = await connectorIdByVendor(ds, 'bitly');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E Bitly W3.zz',
        credsJson: {
          apiKey: 'e2e-w3zz-bitly-access-token',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect(body.creds).toEqual({ apiKey: 'e2e-w3zz-bitly-access-token' });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern W3.zz-F2 — digitalocean (API_KEY, single-field generic arm, apiKey)
  //
  // digitalocean uses the generic materialiseApiKey arm. Field key is `apiKey`
  // (the personal access token). Single password-typed field → Vault.
  // ---------------------------------------------------------------------------
  describe('Pattern W3.zz-F2 — digitalocean: single-field API_KEY { apiKey }', () => {
    it('resolves { authType: API_KEY, creds: { apiKey } }', async () => {
      const connectorId = await connectorIdByVendor(ds, 'digitalocean');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E DigitalOcean W3.zz',
        credsJson: {
          apiKey: 'e2e-w3zz-digitalocean-pat',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect(body.creds).toEqual({ apiKey: 'e2e-w3zz-digitalocean-pat' });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern W3.zz-F3 — front (API_KEY, single-field generic arm, apiKey)
  //
  // front uses the generic materialiseApiKey arm. Field key is `apiKey`
  // (the API token). Single password-typed field → Vault.
  // ---------------------------------------------------------------------------
  describe('Pattern W3.zz-F3 — front: single-field API_KEY { apiKey }', () => {
    it('resolves { authType: API_KEY, creds: { apiKey } }', async () => {
      const connectorId = await connectorIdByVendor(ds, 'front');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E Front W3.zz',
        credsJson: {
          apiKey: 'e2e-w3zz-front-api-token',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      expect(body.creds).toEqual({ apiKey: 'e2e-w3zz-front-api-token' });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern W3.zz-S1 — sentry (API_KEY, dedicated materialise arm, multi-field)
  //
  // authToken is password-typed (→ Vault); organization is text-typed (→ metadata).
  // The generic materialiseApiKey arm reads only `parsed.apiKey` — it would
  // throw "missing apiKey" for sentry because the field key is `authToken`.
  // The dedicated materialiseSentry arm merges both fields correctly.
  //
  // This was previously dead-on-arrival: the runner guard checked for
  // phantom literal 'BEARER_TOKEN' which never matches the svc-seeded 'API_KEY'.
  // Assert `organization` IS present and `authToken` (not `apiKey`) is the key.
  // ---------------------------------------------------------------------------
  describe('Pattern W3.zz-S1 — sentry: dedicated arm authToken + organization', () => {
    it('resolves { authType: API_KEY, creds: { authToken, organization } } — organization must not be dropped', async () => {
      const connectorId = await connectorIdByVendor(ds, 'sentry');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E Sentry W3.zz',
        credsJson: {
          // type=password → Vault
          authToken: 'sntrys_e2e-w3zz-sentry-auth-token',
          // type=text → metadata
          organization: 'e2e-acme-org',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      // `organization` MUST be present — if the generic arm is used, it would
      // throw "missing apiKey" (wrong field key) and never reach resolution.
      // If organization is absent, the runner can't scope Sentry API calls.
      expect(body.creds).toEqual({
        authToken: 'sntrys_e2e-w3zz-sentry-auth-token',
        organization: 'e2e-acme-org',
      });
    });
  });

  // ---------------------------------------------------------------------------
  // Pattern W3.zz-S2 — splunk (API_KEY, dedicated materialise arm, multi-field)
  //
  // token is password-typed (→ Vault); baseUrl is text-typed (→ metadata).
  // baseUrl is SSRF-validated at svc validate time (enforceSchemaRegisteredUrlSsrfGuard
  // case 'splunk' already exists). The generic materialiseApiKey arm reads only
  // `parsed.apiKey` — it would throw "missing apiKey" for splunk because the
  // field key is `token`. The dedicated materialiseSplunk arm merges both.
  //
  // This was previously dead-on-arrival: the runner guard checked for
  // phantom literal 'BEARER_TOKEN' which never matches the svc-seeded 'API_KEY'.
  // Assert `baseUrl` IS present and `token` (not `apiKey`) is the key.
  // ---------------------------------------------------------------------------
  describe('Pattern W3.zz-S2 — splunk: dedicated arm token + baseUrl', () => {
    it('resolves { authType: API_KEY, creds: { token, baseUrl } } — baseUrl must not be dropped', async () => {
      const connectorId = await connectorIdByVendor(ds, 'splunk');

      const instanceId = await createInstance(app, fixture.org.organizationId, admin.accessToken, {
        connectorId,
        name: 'E2E Splunk W3.zz',
        credsJson: {
          // type=password → Vault
          token: 'e2e-w3zz-splunk-bearer-token',
          // type=text → metadata
          // splunk SSRF guard (enforceSchemaRegisteredUrlSsrfGuard case 'splunk') validates
          // this at create-time via DNS-resolving assertPublicUrlAsync (every env).
          // Use splunkcloud.com — a real Splunk-owned public hostname that resolves to
          // a public Splunk IP (same pattern as connectwise uses api-na.myconnectwise.net).
          baseUrl: 'https://splunkcloud.com:8089',
        },
      });

      const res = await resolveCredentials(app, instanceId, flowRunId);
      expect(res.status).toBe(200);

      const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
      expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
      // `baseUrl` MUST be present — without it the runner cannot construct
      // any Splunk API request URL.
      // `token` MUST be present under key `token` (not `apiKey`).
      expect(body.creds).toEqual({
        token: 'e2e-w3zz-splunk-bearer-token',
        baseUrl: 'https://splunkcloud.com:8089',
      });
    });
  });
});
