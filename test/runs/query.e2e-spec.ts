import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { Flow, type FlowGraph, FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';

/** The seed helper attaches a `data` graph to the returned Flow (no DB column). */
type SeededFlow = Flow & { data: FlowGraph };

describe('GET /organizations/:orgId/runs[/:flowRunId] (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();
    jwt = app.get(JwtService);
    ds = app.get(DataSource);
  });

  afterAll(async () => {
    await app?.close();
  });

  async function seedThreeRuns(
    orgId: string,
    flowId: string,
    snapshot: FlowGraph,
  ): Promise<{
    succeeded: FlowRun;
    failedFresh: FlowRun;
    failedExhausted: FlowRun;
  }> {
    const repo = ds.getRepository(FlowRun);
    const succeeded = await repo.save(
      repo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.SUCCEEDED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: snapshot,
      }),
    );
    const failedFresh = await repo.save(
      repo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: snapshot,
        error: { type: 'X', message: 'transient' },
      }),
    );
    const failedExhausted = await repo.save(
      repo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 3,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: snapshot,
        error: { type: 'X', message: 'exhausted' },
      }),
    );
    return { succeeded, failedFresh, failedExhausted };
  }

  it('GET /:flowRunId returns the row (org-scoped)', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const { succeeded } = await seedThreeRuns(org.organizationId, flow.flowId, (flow as SeededFlow).data);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt);

    try {
      const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${succeeded.flowRunId}`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(200);

      const body = jsonBody<FlowRun>(res);
      expect(body.flowRunId).toBe(succeeded.flowRunId);
      expect(body.status).toBe(RunStatusENUM.SUCCEEDED);
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('GET / lists all runs in the org (DESC by enqueuedAt)', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    await seedThreeRuns(org.organizationId, flow.flowId, (flow as SeededFlow).data);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt);

    try {
      const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(200);

      const body = jsonBody<FlowRun[]>(res);
      expect(Array.isArray(body)).toBe(true);
      expect(body.length).toBe(3);
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('GET /?status=FAILED&exhausted=true returns only retry-exhausted FAILED rows', async () => {
    const { org, flow } = await seedOrgAndFlow(ds);
    const { failedExhausted } = await seedThreeRuns(org.organizationId, flow.flowId, (flow as SeededFlow).data);
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt);

    try {
      const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs?status=FAILED&exhausted=true`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(200);

      const ids = jsonBody<FlowRun[]>(res).map((r) => r.flowRunId);
      expect(ids).toEqual([failedExhausted.flowRunId]);
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('GET /:flowRunId returns 404 when the row is in a different org', async () => {
    const { org: orgA } = await seedOrgAndFlow(ds);
    const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
    const { succeeded: rowB } = await seedThreeRuns(orgB.organizationId, flowB.flowId, (flowB as SeededFlow).data);
    const bootstrapped = await bootstrapTestUser(ds, orgA.organizationId, jwt);

    try {
      await request(httpServer(app)).get(`/organizations/${orgA.organizationId}/runs/${rowB.flowRunId}`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(404);
    } finally {
      await deleteSeededOrg(ds, orgA.organizationId);
      await deleteSeededOrg(ds, orgB.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });
});
