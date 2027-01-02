import type { IncomingMessage, ServerResponse } from 'node:http';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Alert, AlertKindENUM, AlertSeverityENUM, AlertSourceENUM, FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import express from 'express';
import { AppModule } from '../src/app.module.js';
import { httpServer, internalHmacHeaders } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';

const INTERNAL_TOKEN = 'e2e-internal-token-secret-for-testing';

describe('POST /internal/runs/:flowRunId/terminal (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;

  let orgId: string;
  let flowId: string;
  let flowRunId: string;

  beforeAll(async () => {
    process.env['SVC_INTERNAL_TOKEN'] = INTERNAL_TOKEN;

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    // Install rawBody capture so InternalRunnerGuard can verify the v2 HMAC body-binding.
    const captureRawBody = (req: IncomingMessage & { rawBody?: Buffer }, _res: ServerResponse, buf: Buffer): void => {
      req.rawBody = Buffer.from(buf);
    };
    app.use(express.json({ verify: captureRawBody }));
    await app.init();
    ds = app.get(DataSource);

    // Seed org + flow + a failed FlowRun fixture.
    const { org, flow } = await seedOrgAndFlow(ds);
    orgId = org.organizationId;
    flowId = flow.flowId;

    const runRepo = ds.getRepository(FlowRun);
    const run = await runRepo.save(
      runRepo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: flow as unknown as FlowRun['flowSnapshot'],
      }),
    );
    flowRunId = run.flowRunId;
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, orgId).catch(() => {
      /* best-effort */
    });
    await app?.close();
  });

  function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      organizationId: orgId,
      flowId,
      flowName: 'My Flow',
      status: 'FAILED',
      errorType: 'COMPONENT_ERROR',
      errorMessage: 'boom',
      finishedAt: new Date().toISOString(),
      ...overrides,
    };
  }

  it('401 without bearer token', async () => {
    await request(httpServer(app)).post(`/internal/runs/${flowRunId}/terminal`).send(body()).expect(401);
  });

  it('204 with valid token; inserts a RUN_FAILED alert via the listener', async () => {
    const path = `/internal/runs/${flowRunId}/terminal`;
    const reqBody = body({ status: 'FAILED' });
    await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, reqBody))
      .send(reqBody)
      .expect(204);

    // The alert consumer is async via EventEmitter2; poll briefly.
    const alertRepo = ds.getRepository(Alert);
    let alert: Alert | null = null;
    for (let i = 0; i < 20; i++) {
      alert = await alertRepo.findOne({
        where: { organizationId: orgId, sourceId: flowId },
      });
      if (alert) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(alert).not.toBeNull();
    expect(alert?.kind).toBe('RUN_FAILED');
  });

  it('404 when payload organizationId does not match the row', async () => {
    // The controller does findOne({ where: { flowRunId, organizationId } }).
    // A mismatched organizationId means no row is found, which throws
    // NotFoundException (404) — not a validation error (400).
    const path = `/internal/runs/${flowRunId}/terminal`;
    const reqBody = body({ organizationId: '00000000-0000-0000-0000-000000000000' });
    await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, reqBody))
      .send(reqBody)
      .expect(404);
  });

  it('404 when flowRunId does not exist', async () => {
    const path = '/internal/runs/00000000-0000-4000-8000-000000000099/terminal';
    const reqBody = body();
    await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, reqBody))
      .send(reqBody)
      .expect(404);
  });

  it('400 on unknown status string', async () => {
    const path = `/internal/runs/${flowRunId}/terminal`;
    const reqBody = body({ status: 'WAT' });
    await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, reqBody))
      .send(reqBody)
      .expect(400);
  });

  it('204 for SUCCEEDED status', async () => {
    await ds.getRepository(FlowRun).update({ flowRunId, organizationId: orgId }, { status: RunStatusENUM.SUCCEEDED });
    const path = `/internal/runs/${flowRunId}/terminal`;
    const reqBody = body({ status: 'SUCCEEDED', errorType: null, errorMessage: null });
    await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, reqBody))
      .send(reqBody)
      .expect(204);
  });

  it('SUCCEEDED resolves the prior RUN_FAILED incident (bug #13 regression)', async () => {
    // Self-contained: seed a fresh org/flow/run + directly insert a RUN_FAILED
    // incident so this test does not depend on a sibling test's side effect.
    // A SUCCEEDED terminal for the same flow should trip the recovery flow:
    // insert a RUN_RECOVERED row + UPDATE the incident's resolvedAt. Pre-fix,
    // a CHECK constraint blocked the UPDATE and the listener swallowed the
    // QueryFailedError — incident stayed unresolved and no recovery row.
    const { org: recoveryOrg, flow: recoveryFlow } = await seedOrgAndFlow(ds);
    const recoveryOrgId = recoveryOrg.organizationId;
    const recoveryFlowId = recoveryFlow.flowId;

    const runRepo = ds.getRepository(FlowRun);
    const recoveryRun = await runRepo.save(
      runRepo.create({
        organizationId: recoveryOrgId,
        flowId: recoveryFlowId,
        status: RunStatusENUM.SUCCEEDED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: recoveryFlow as unknown as FlowRun['flowSnapshot'],
      }),
    );
    const recoveryRunId = recoveryRun.flowRunId;

    // Directly insert the RUN_FAILED incident row so the recovery test doesn't
    // depend on an earlier test having fired the FAILED terminal path.
    const alertRepo = ds.getRepository(Alert);
    await alertRepo.save(
      alertRepo.create({
        organizationId: recoveryOrgId,
        kind: AlertKindENUM.RUN_FAILED,
        severity: AlertSeverityENUM.ERROR,
        title: 'Flow failed (e2e seed)',
        body: null,
        source: AlertSourceENUM.FLOW,
        sourceId: recoveryFlowId,
        impact: { count: 1, runsAffected: 1, errorType: 'COMPONENT_ERROR' },
        ackBy: null,
        ackAt: null,
        resolvedAt: null,
        relatedAlertId: null,
      }),
    );

    const recoveryBody = {
      organizationId: recoveryOrgId,
      flowId: recoveryFlowId,
      flowName: 'Recovery Test Flow',
      status: 'SUCCEEDED',
      errorType: null,
      errorMessage: null,
      finishedAt: new Date().toISOString(),
    };
    const path = `/internal/runs/${recoveryRunId}/terminal`;
    await request(httpServer(app))
      .post(path)
      .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
      .set(internalHmacHeaders(INTERNAL_TOKEN, 'POST', path, recoveryBody))
      .send(recoveryBody)
      .expect(204);

    let incident: Alert | null = null;
    let recovery: Alert | null = null;
    for (let i = 0; i < 20; i++) {
      incident = await alertRepo.findOne({ where: { organizationId: recoveryOrgId, sourceId: recoveryFlowId, kind: AlertKindENUM.RUN_FAILED } });
      recovery = await alertRepo.findOne({ where: { organizationId: recoveryOrgId, sourceId: recoveryFlowId, kind: AlertKindENUM.RUN_RECOVERED } });
      if (incident?.resolvedAt && recovery) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(incident).not.toBeNull();
    expect(incident?.resolvedAt).toBeTruthy();
    expect(recovery).not.toBeNull();
    expect(recovery?.relatedAlertId).toBe(incident?.alertId);

    // Teardown: clean up the recovery org fixture.
    await alertRepo.delete({ organizationId: recoveryOrgId });
    await deleteSeededOrg(ds, recoveryOrgId).catch(() => {
      /* best-effort */
    });
  });
});
