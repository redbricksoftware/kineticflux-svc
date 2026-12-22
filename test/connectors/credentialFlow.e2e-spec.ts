import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, type QueryDeepPartialEntity } from 'typeorm';
import request from 'supertest';
import express from 'express';
import nock from 'nock';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
import {
  Connector,
  ConnectorEnvironmentENUM,
  ConnectorInstance,
  CredentialTestStatusENUM,
  FlowRun,
  FlowVersion,
  OrganizationVault,
  OrgVaultRecoveryShare,
  PermissionENUM,
  RoleENUM,
  RunStatusENUM,
  SecretAccessLog,
  SecretRef,
  type FlowGraph,
} from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { ConnectorRegistryService } from '../../src/connectors/services/connectorRegistry.service.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from '../helpers/seedFixtures.js';
import { spawnWorker, type SpawnedWorker } from '../helpers/spawnWorker.js';
import { httpServer, jsonBody } from '../helpers/http.js';

const INTERNAL_TOKEN = 'e2e-credential-flow-internal-token';

// Hand-crafted PEM strings — match the AdpMTLSOAuth2CredentialsDTO regex
// (`-----BEGIN CERTIFICATE-----` … `-----END CERTIFICATE-----`) and the >=50
// char length floor, without being a real key/cert. The runner stub never
// validates the bytes; svc only checks the regex.
const PEM_CERT_A = `-----BEGIN CERTIFICATE-----\n${'A'.repeat(64)}\n${'B'.repeat(64)}\n-----END CERTIFICATE-----\n`;
const PEM_CERT_B = `-----BEGIN CERTIFICATE-----\n${'C'.repeat(64)}\n${'D'.repeat(64)}\n-----END CERTIFICATE-----\n`;
const PEM_KEY_A = `-----BEGIN PRIVATE KEY-----\n${'E'.repeat(64)}\n${'F'.repeat(64)}\n-----END PRIVATE KEY-----\n`;

const ADP_CREDS_A = {
  clientId: 'adp-client-id-A',
  clientSecret: 'adp-client-secret-A',
  certificatePem: PEM_CERT_A,
  privateKeyPem: PEM_KEY_A,
} as const;

/**
 * Subclass overrides only `validateAndRun` so the credential-test endpoint
 * returns VERIFIED without invoking the real ADP runner adapter (which would
 * try to mTLS-handshake against accounts.adp.com). All other registry methods
 * (`getSchema`, `tryGetSchema`, `vendors`, `entries`) keep their real behaviour
 * — `ConnectorInstanceService` depends on `tryGetSchema('adp')` to drive its
 * fast-path vs rotate-path patch dispatch, and the internal resolver depends
 * on `getSchema('adp')` to derive the field locations.
 */
class StubVerifiedConnectorRegistryService extends ConnectorRegistryService {
  validateAndRun(_vendor: string, _fields: Record<string, unknown>) {
    return Promise.resolve({ status: CredentialTestStatusENUM.VERIFIED, durationMs: 1 });
  }
}

/**
 * Full credential lifecycle e2e — Plan §"Rebadged: Task 46".
 *
 * Walks the canvas authentication UX end-to-end against the real Postgres test
 * DB and a spawned runner worker:
 *   1. authenticate as a CONNECTOR_MANAGE user
 *   2. POST /credential-test (registry override returns VERIFIED)
 *   3. POST /connectors (create ConnectorInstance with lastTestStatus=VERIFIED)
 *   4. GET /connectors (row visible with env + lastTestStatus)
 *   5. wire an `adp-stub` flow node bound to the new instance
 *   6. POST /flows/:id/runs and watch the worker drive it to SUCCEEDED — proves
 *      the resolver pipeline (worker → svc /internal/...resolved-credentials
 *      → vault decrypt → MTLS_OAUTH2 envelope → component) end-to-end
 *   7. PATCH rename (no rotation), PATCH non-secret field (fast-path, no rotation),
 *      PATCH certificatePem (rotate path — new SecretRef, old soft-deleted)
 *
 * The svc app is started with `app.listen(0, '127.0.0.1')` so the spawned worker child can
 * fetch `/internal/connector-instances/:id/resolved-credentials` over HTTP.
 */
describe('Credential lifecycle e2e — ADP create → test → save → assign → run → rotate', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let worker: SpawnedWorker;
  let svcUrl: string;

  let fixture: SeededFixture;
  let admin: BootstrappedUser;
  let adpConnectorId: string;

  // Carried across the sequential `it` blocks.
  let instanceId: string;
  let initialSecretRefId: string;

  beforeAll(async () => {
    process.env.SVC_INTERNAL_TOKEN = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(ConnectorRegistryService)
      .useClass(StubVerifiedConnectorRegistryService)
      .compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(prodValidationPipe());
    // Install rawBody capture so InternalRunnerGuard can verify the v2 HMAC
    // body-binding on the worker's POST /internal/connector-instances/:id/adp-request
    // calls (steps 5+6) — mirrors internal-run-terminal.e2e-spec.ts. Nest's default
    // body parser (no `bodyParser: false` + manual express.json) never populates
    // `req.rawBody`, which the guard falls back to '' for — fine for the bodyless
    // GET /resolved-credentials calls, but silently breaks HMAC verification for
    // any POST body the guard also gates.
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();
    // Expose the internal endpoints over HTTP so the spawned worker can
    // resolve credentials. supertest doesn't need this; the worker child does.
    await app.listen(0, '127.0.0.1');
    const port = (httpServer(app).address() as AddressInfo).port;
    svcUrl = `http://127.0.0.1:${port}`;
    process.env.SVC_INTERNAL_URL = svcUrl;

    ds = app.get(DataSource);
    jwt = app.get(JwtService);

    fixture = await seedOrgAndFlow(ds);
    admin = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT, PermissionENUM.FLOW_EXECUTE, PermissionENUM.CONNECTOR_MANAGE], RoleENUM.ADMIN);

    const adp = await ds.getRepository(Connector).findOneOrFail({ where: { vendor: 'adp' } });
    adpConnectorId = adp.connectorId;

    worker = await spawnWorker({
      queue: 'runs-default',
      concurrency: 1,
      componentBootstrap: resolve(__dirname, '../helpers/adpStubComponent.mjs'),
    });
  });

  afterAll(async () => {
    await worker?.stop();
    // FK-aware teardown — order mirrors orgVault.e2e-spec.ts plus the extra
    // ConnectorInstance + SecretRef rows this suite creates. connector_instances
    // RESTRICTs on secret_refs, so the instance MUST be deleted before the
    // refs; vault + audit rows are pure data and gate the final org delete.
    const orgId = fixture?.org?.organizationId;
    if (orgId) {
      await ds.getRepository(ConnectorInstance).delete({ organizationId: orgId });
      await ds.getRepository(SecretRef).delete({ organizationId: orgId });
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
      await ds.getRepository(OrgVaultRecoveryShare).delete({ organizationId: orgId });
      await ds.getRepository(OrganizationVault).delete({ organizationId: orgId });
    }
    // Delete org (and its FlowRuns) BEFORE the admin user to satisfy the
    // flow_runs.actorUserId FK — same pattern as enqueue.e2e-spec.ts.
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);
    if (admin) await deleteBootstrappedUser(ds, admin);
    await app?.close();
  });

  it('step 2 — POST /credential-test returns VERIFIED', async () => {
    const res = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/connectors/adp/credential-test`).set('Authorization', `Bearer ${admin.accessToken}`).send({ fields: ADP_CREDS_A }).expect(200);

    const body = jsonBody<{ status: CredentialTestStatusENUM; durationMs: number }>(res);
    expect(body.status).toBe(CredentialTestStatusENUM.VERIFIED);
    expect(typeof body.durationMs).toBe('number');
  });

  it('step 3 — POST /connectors creates the ConnectorInstance', async () => {
    // `lastTestStatus` / `lastTestedAt` are server-managed and NOT accepted on
    // the create DTO (commit d8924d7, M3/M21): a freshly-created instance is
    // always untested (`lastTestStatus: null`), because a client must not be
    // able to self-assert VERIFIED without an actual server-side credential
    // test. The canvas re-verifies post-create via the instance-level
    // credential-test endpoint. So we do NOT send those fields and we expect
    // `lastTestStatus` to come back null here.
    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/connectors`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        connectorId: adpConnectorId,
        name: 'E2E ADP Production',
        credsJson: ADP_CREDS_A,
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      })
      .expect(201);

    const body = jsonBody<{ connectorInstanceId: string; connectorVendor: string; secretRefId: string; environment: ConnectorEnvironmentENUM; lastTestStatus: CredentialTestStatusENUM | null }>(res);
    expect(body.connectorInstanceId).toBeDefined();
    expect(body.connectorVendor).toBe('adp');
    expect(body.secretRefId).toBeDefined();
    expect(body.environment).toBe(ConnectorEnvironmentENUM.PRODUCTION);
    expect(body.lastTestStatus).toBeNull();
    instanceId = body.connectorInstanceId;
    initialSecretRefId = body.secretRefId;
  });

  it('step 4 — GET /connectors lists the saved instance with env (untested on create)', async () => {
    const res = await request(httpServer(app)).get(`/organizations/${fixture.org.organizationId}/connectors`).set('Authorization', `Bearer ${admin.accessToken}`).expect(200);

    const row = (res.body as Array<Record<string, unknown>>).find((i) => i.connectorInstanceId === instanceId);
    expect(row).toBeDefined();
    expect(row?.environment).toBe(ConnectorEnvironmentENUM.PRODUCTION);
    // Server-managed: a created-but-not-yet-tested instance reports null (see step 3).
    expect(row?.lastTestStatus).toBeNull();
    expect(row?.connectorVendor).toBe('adp');
  });

  it('steps 5+6 — flow run with the instance binding completes SUCCEEDED', async () => {
    // Post-SEC-ADP (2026-06-05) svc refuses to resolve MTLS_OAUTH2 through the
    // generic resolved-credentials endpoint — cert/key/clientSecret never leave
    // svc. The adp-stub component instead drives the real mTLS egress proxy
    // (POST /internal/connector-instances/:id/adp-request), which performs the
    // OAuth mint against accounts.adp.com and the resource call against
    // api.adp.com from THIS (svc/jest) process — nock both. The token-mint body
    // matcher asserts svc used this instance's own saved (Vault-decrypted)
    // clientId/clientSecret, and the resource-call header matcher asserts the
    // minted token round-tripped — together proving the saved creds carried
    // end-to-end through Vault -> svc mint -> ADP resource call intact.
    const ADP_ACCESS_TOKEN = 'e2e-adp-access-token';
    const tokenScope = nock('https://accounts.adp.com')
      .post('/auth/oauth/v2/token', (body: unknown) => {
        // nock decodes an `application/x-www-form-urlencoded` body into an
        // object (qs-parsed) rather than handing back the raw wire string.
        if (typeof body === 'string') {
          return body.includes(`client_id=${encodeURIComponent(ADP_CREDS_A.clientId)}`) && body.includes(`client_secret=${encodeURIComponent(ADP_CREDS_A.clientSecret)}`);
        }
        const parsed = body as Record<string, unknown>;
        return parsed['client_id'] === ADP_CREDS_A.clientId && parsed['client_secret'] === ADP_CREDS_A.clientSecret;
      })
      .reply(200, { access_token: ADP_ACCESS_TOKEN, expires_in: 3600 });
    const resourceScope = nock('https://api.adp.com').get('/hr/v2/worker-demo').matchHeader('authorization', `Bearer ${ADP_ACCESS_TOKEN}`).reply(200, { clientId: ADP_CREDS_A.clientId });

    // Rewire the seeded flow's FlowVersion graph to a single adp-stub vertex
    // bound to the new instance. The stub asserts `clientId === ADP_CREDS_A.clientId`
    // inside the worker and emits `{ matched: true, clientId }` — proves the
    // egress-proxy pipeline carried the real creds end-to-end.
    const adpGraph: FlowGraph = {
      nodes: [
        {
          id: 'v1',
          type: 'component',
          position: { x: 0, y: 0 },
          data: {
            componentId: 'adp-stub',
            connector_instance_id: instanceId,
            expected_client_id: ADP_CREDS_A.clientId,
          },
        },
      ],
      edges: [],
      viewport: { x: 0, y: 0, zoom: 1 },
    };
    await ds.getRepository(FlowVersion).update({ flowVersionId: fixture.flow.publishedVersionId! }, { data: adpGraph } as unknown as QueryDeepPartialEntity<FlowVersion>);

    const enqueue = await request(httpServer(app)).post(`/organizations/${fixture.org.organizationId}/flows/${fixture.flow.flowId}/runs`).set('Authorization', `Bearer ${admin.accessToken}`).send({ inputs: {} }).expect(201);

    const flowRunId = jsonBody<{ flowRunId: string }>(enqueue).flowRunId;
    expect(flowRunId).toMatch(/^[0-9a-f-]{36}$/);

    const repo = ds.getRepository(FlowRun);
    const start = Date.now();
    let final = await repo.findOneOrFail({ where: { flowRunId } });
    while (final.status !== RunStatusENUM.SUCCEEDED && final.status !== RunStatusENUM.FAILED) {
      if (Date.now() - start > 60_000) {
        throw new Error(`flow run stuck at ${final.status} after 60s`);
      }
      await new Promise((r) => setTimeout(r, 250));
      final = await repo.findOneOrFail({ where: { flowRunId } });
    }
    expect(final.status).toBe(RunStatusENUM.SUCCEEDED);

    // `FlowRun.result` is `@Column({ select: false })` (shared-dto flowRun.entity),
    // so the default find above never hydrates it — `final.result` is undefined
    // even on a SUCCEEDED run. Re-read with an explicit addSelect to assert the
    // worker-written payload. (Same select:false trap fixed in enqueue.e2e — R3-XPKG1.)
    const withResult = await repo.createQueryBuilder('fr').where('fr.flowRunId = :flowRunId', { flowRunId }).addSelect('fr.result').getOneOrFail();
    expect(withResult.result).toEqual({
      outputs: { v1: { matched: true, clientId: ADP_CREDS_A.clientId } },
    });
    expect(tokenScope.isDone()).toBe(true);
    expect(resourceScope.isDone()).toBe(true);
    nock.cleanAll();
  }, 90_000);

  it('step 7a — PATCH name renames the instance without rotating the secret', async () => {
    const res = await request(httpServer(app)).patch(`/organizations/${fixture.org.organizationId}/connectors/${instanceId}`).set('Authorization', `Bearer ${admin.accessToken}`).send({ name: 'E2E ADP Production (renamed)' }).expect(200);

    const body = jsonBody<{ name: string; secretRefId: string }>(res);
    expect(body.name).toBe('E2E ADP Production (renamed)');
    expect(body.secretRefId).toBe(initialSecretRefId);
  });

  it('step 7b — PATCH with non-secret credsJsonPatch leaves the SecretRef in place', async () => {
    // The ADP credential schema marks `clientId` as type=text (non-vault).
    // The fast-path dispatch should merge into ConnectorInstance.metadata and
    // NOT rotate the SecretRef.
    const res = await request(httpServer(app))
      .patch(`/organizations/${fixture.org.organizationId}/connectors/${instanceId}`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ credsJsonPatch: { clientId: 'adp-client-id-A-edited' } })
      .expect(200);

    expect(jsonBody<{ secretRefId: string }>(res).secretRefId).toBe(initialSecretRefId);

    const stillActive = await ds.getRepository(SecretRef).findOneOrFail({ where: { secretRefId: initialSecretRefId } });
    expect(stillActive.isActive).toBe(true);
  });

  it('step 7c — PATCH new certificatePem rotates the SecretRef and soft-deletes the old', async () => {
    const res = await request(httpServer(app))
      .patch(`/organizations/${fixture.org.organizationId}/connectors/${instanceId}`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({ credsJsonPatch: { certificatePem: PEM_CERT_B } })
      .expect(200);

    const body = jsonBody<{ secretRefId: string }>(res);
    expect(body.secretRefId).toBeDefined();
    expect(body.secretRefId).not.toBe(initialSecretRefId);

    const refRepo = ds.getRepository(SecretRef);
    // Old ref: either soft-deleted (isActive=false) OR hard-deleted by the
    // post-commit cleanup pass (no FlowSecretBindings reference it, so the
    // service's softDelete() short-circuits to a hard delete). Both outcomes
    // satisfy the invariant "old ref is no longer in use".
    const oldRef = await refRepo.findOne({ where: { secretRefId: initialSecretRefId } });
    if (oldRef !== null) {
      expect(oldRef.isActive).toBe(false);
    }

    const newRef = await refRepo.findOneOrFail({ where: { secretRefId: body.secretRefId } });
    expect(newRef.isActive).toBe(true);
  });
});
