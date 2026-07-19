/**
 * SVC-BUG-319 regression e2e — multi-field API_KEY credential resolution.
 *
 * Proves the schema-driven generic API_KEY materialiser returns the FULL field
 * set (not just `{ apiKey }`) for a multi-field API_KEY vendor. Datadog is the
 * canonical SOFT-break case: `site` is non-secret metadata, `apiKey` + `appKey`
 * are Vault secrets. The pre-fix arm returned only `{ apiKey }`, so `site` and
 * `appKey` were dropped and every run failed with CONNECTOR_AUTH_FAILED even
 * though create ✅ + Test ✅.
 *
 * Walks the real create → resolve round-trip against Postgres + a real Vault:
 *   1. POST /organizations/:orgId/connectors — create the datadog instance
 *      (the create path splits site → instance.metadata, apiKey/appKey → Vault).
 *   2. seed a FlowRun as the IDOR anchor for the resolve endpoint.
 *   3. GET /internal/connector-instances/:id/resolved-credentials — assert the
 *      envelope `creds` carries ALL THREE fields.
 *
 * Skips cleanly when `KF_E2E_VAULT=skip` (Docker unavailable).
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import {
  ConnectorAuthTypeENUM,
  ConnectorEnvironmentENUM,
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

const INTERNAL_TOKEN = 'e2e-svc-bug-319-internal-token-long-enough-for-hmac';

const DATADOG_CREDS = { site: 'us5.datadoghq.com', apiKey: 'dd-e2e-api-key-123', appKey: 'dd-e2e-app-key-456' } as const;

describeVault('SVC-BUG-319: multi-field API_KEY resolve returns ALL fields (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let fixture: SeededFixture;
  let admin: BootstrappedUser;

  let instanceId: string;
  let secretRefId: string;
  let flowRunId: string;

  beforeAll(async () => {
    process.env.SVC_INTERNAL_TOKEN = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(prodValidationPipe());
    // Install rawBody capture so InternalRunnerGuard can verify the v2 HMAC
    // body-binding (bodyless GET → guard falls back to '' hash, fine).
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    fixture = await seedOrgAndFlow(ds);
    admin = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);
  }, 90_000);

  afterAll(async () => {
    const orgId = fixture?.org?.organizationId;
    if (orgId) {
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

  it('step 1: create the datadog instance — site → metadata, apiKey/appKey → Vault', async () => {
    const datadog: Array<{ connectorId: string }> = await ds.query(`SELECT "connectorId" FROM connectors WHERE vendor = 'datadog' LIMIT 1`);
    expect(datadog).toHaveLength(1);

    const res = await request(httpServer(app))
      .post(`/organizations/${fixture.org.organizationId}/connectors`)
      .set('Authorization', `Bearer ${admin.accessToken}`)
      .send({
        connectorId: datadog[0].connectorId,
        name: 'E2E Datadog (multi-field API_KEY)',
        authType: ConnectorAuthTypeENUM.API_KEY,
        credsJson: { ...DATADOG_CREDS },
        environment: ConnectorEnvironmentENUM.PRODUCTION,
      });

    expect(res.status).toBe(201);
    const body = jsonBody<{ connectorInstanceId: string; secretRefId: string }>(res);
    instanceId = body.connectorInstanceId;
    secretRefId = body.secretRefId;
    expect(instanceId).toBeTruthy();
    expect(secretRefId).toBeTruthy();

    // The non-secret `site` field must land on instance.metadata (schema-driven split).
    const inst = await ds.getRepository(ConnectorInstance).findOneOrFail({ where: { connectorInstanceId: instanceId, organizationId: fixture.org.organizationId } });
    expect(inst.metadata).toMatchObject({ site: DATADOG_CREDS.site });
  });

  it('step 2: seed a FlowRun for the IDOR anchor', async () => {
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

  it('step 3: GET resolved-credentials — envelope carries site + apiKey + appKey (not just apiKey)', async () => {
    const path = `/internal/connector-instances/${instanceId}/resolved-credentials`;
    const res = await request(httpServer(app))
      .get(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set({
        ...internalHmacHeaders(INTERNAL_TOKEN, 'GET', path),
        'x-kf-run-id': flowRunId,
      });

    expect(res.status).toBe(200);
    const body = jsonBody<{ authType: string; creds: Record<string, unknown> }>(res);
    expect(body.authType).toBe(ConnectorAuthTypeENUM.API_KEY);
    // The regression: pre-fix this was `{ apiKey }` only. All three must be present.
    expect(body.creds).toEqual({ site: DATADOG_CREDS.site, apiKey: DATADOG_CREDS.apiKey, appKey: DATADOG_CREDS.appKey });
  });
});
