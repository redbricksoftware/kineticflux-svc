import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { Flow, type FlowGraph, FlowRun, PermissionENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';

/** 409 RUN_NOT_CANCELLABLE error envelope. */
interface RunNotCancellableError {
  code: string;
}

/** The seed helper attaches a `data` graph to the returned Flow (no DB column). */
type SeededFlow = Flow & { data: FlowGraph };

async function seedQueuedRun(ds: DataSource, orgId: string, flowId: string, snapshot: FlowRun['flowSnapshot']): Promise<FlowRun> {
  const repo = ds.getRepository(FlowRun);
  return repo.save(
    repo.create({
      organizationId: orgId,
      flowId,
      status: RunStatusENUM.QUEUED,
      triggeredBy: RunTriggerENUM.API,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      attempt: 1,
      maxRetries: 3,
      autoRetry: false,
      inputs: {},
      flowSnapshot: snapshot,
    }),
  );
}

async function seedRunWithStatus(ds: DataSource, orgId: string, flowId: string, snapshot: FlowRun['flowSnapshot'], status: RunStatusENUM): Promise<FlowRun> {
  const repo = ds.getRepository(FlowRun);
  return repo.save(
    repo.create({
      organizationId: orgId,
      flowId,
      status,
      triggeredBy: RunTriggerENUM.API,
      priorityTier: RunPriorityTierENUM.DEFAULT,
      attempt: 1,
      maxRetries: 3,
      autoRetry: false,
      inputs: {},
      flowSnapshot: snapshot,
    }),
  );
}

describe('POST /organizations/:orgId/runs/:flowRunId/cancel (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    jwt = app.get(JwtService);
    ds = app.get(DataSource);
  });

  afterAll(async () => {
    await app?.close();
  });

  it('returns 401 without auth', async () => {
    await request(httpServer(app)).post('/organizations/00000000-0000-0000-0000-000000000000/runs/00000000-0000-0000-0000-000000000001/cancel').expect(401);
  });

  it('returns 403 with auth but no FLOW_EXECUTE permission', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const run = await seedQueuedRun(ds, org.organizationId, flow.flowId, (flow as SeededFlow).data);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);

    try {
      await request(httpServer(app)).post(`/organizations/${org.organizationId}/runs/${run.flowRunId}/cancel`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(403);
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('returns 202 and transitions a QUEUED run to CANCELLED', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const run = await seedQueuedRun(ds, org.organizationId, flow.flowId, (flow as SeededFlow).data);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE]);

    try {
      const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/runs/${run.flowRunId}/cancel`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(202);

      expect(res.body).toEqual({ flowRunId: run.flowRunId, status: RunStatusENUM.CANCELLED });

      const refreshed = await ds.getRepository(FlowRun).findOneOrFail({ where: { flowRunId: run.flowRunId } });
      expect(refreshed.status).toBe(RunStatusENUM.CANCELLED);
      expect(refreshed.finishedAt).toBeTruthy();
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('returns 202 for a RUNNING run without changing the DB row (worker handles transition)', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const run = await seedRunWithStatus(ds, org.organizationId, flow.flowId, (flow as SeededFlow).data, RunStatusENUM.RUNNING);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE]);

    try {
      const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/runs/${run.flowRunId}/cancel`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(202);

      expect(res.body).toEqual({ flowRunId: run.flowRunId, status: RunStatusENUM.RUNNING });

      const refreshed = await ds.getRepository(FlowRun).findOneOrFail({ where: { flowRunId: run.flowRunId } });
      expect(refreshed.status).toBe(RunStatusENUM.RUNNING);
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('returns 409 when the run is in a terminal status', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const run = await seedRunWithStatus(ds, org.organizationId, flow.flowId, (flow as SeededFlow).data, RunStatusENUM.SUCCEEDED);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE]);

    try {
      const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/runs/${run.flowRunId}/cancel`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(409);

      expect(jsonBody<RunNotCancellableError>(res).code).toBe('RUN_NOT_CANCELLABLE');
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('returns 403 for cross-org cancel attempt', async () => {
    const { org: orgA } = await seedOrgAndFlow(ds);
    const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
    const runB = await seedQueuedRun(ds, orgB.organizationId, flowB.flowId, (flowB as SeededFlow).data);
    const bootstrapped = await bootstrapTestUser(ds, orgA.organizationId, jwt, [PermissionENUM.FLOW_EXECUTE]);

    try {
      await request(httpServer(app)).post(`/organizations/${orgA.organizationId}/runs/${runB.flowRunId}/cancel`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(403);
    } finally {
      await deleteSeededOrg(ds, orgA.organizationId);
      await deleteSeededOrg(ds, orgB.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });
});
