import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { Flow, type FlowGraph, FlowRun, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { EMPTY_FLOW_GRAPH, seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';

/** The seed helper attaches a `data` graph to the returned Flow (no DB column). */
type SeededFlow = Flow & { data: FlowGraph };

/** POST /rerun created-run response. */
interface RunCreated {
  flowRunId: string;
}

/** `v1` is a trigger: run inputs are payloads for triggers, never settings for a step (svc-094-01). */
const TRIGGER_GRAPH: FlowGraph = { ...EMPTY_FLOW_GRAPH, nodes: [{ id: 'v1', type: 'component', position: { x: 0, y: 0 }, data: { componentId: 'generic.webhook_trigger' } }] };

describe('POST /organizations/:orgId/runs/:flowRunId/rerun (e2e)', () => {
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

  it('creates a new FlowRun row with parentFlowRunId + MANUAL_RERUN', async () => {
    const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: TRIGGER_GRAPH });
    const repo = ds.getRepository(FlowRun);
    const parent = await repo.save(
      repo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 3,
        maxRetries: 3,
        autoRetry: true,
        inputs: { v1: { value: 'orig' } },
        flowSnapshot: (flow as SeededFlow).data, // NOT NULL per spec § 9.1
        error: { type: 'Boom', message: 'kaboom' },
      }),
    );
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt);

    try {
      const res = await request(httpServer(app)).post(`/organizations/${org.organizationId}/runs/${parent.flowRunId}/rerun`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({}).expect(201);

      const newId = jsonBody<RunCreated>(res).flowRunId;
      expect(newId).not.toBe(parent.flowRunId);

      const child = await repo.findOneOrFail({ where: { flowRunId: newId } });
      expect(child.parentFlowRunId).toBe(parent.flowRunId);
      expect(child.triggeredBy).toBe(RunTriggerENUM.MANUAL_RERUN);
      expect(child.attempt).toBe(1);
      expect(child.status).toBe(RunStatusENUM.QUEUED);
      expect(child.inputs).toEqual({ v1: { value: 'orig' } });
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('overrides inputs when body.inputs is provided', async () => {
    const { org, flow } = await seedOrgAndFlow(ds, { flowGraph: TRIGGER_GRAPH });
    const repo = ds.getRepository(FlowRun);
    const parent = await repo.save(
      repo.create({
        organizationId: org.organizationId,
        flowId: flow.flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 3,
        maxRetries: 3,
        autoRetry: true,
        inputs: { v1: { value: 'orig' } },
        flowSnapshot: (flow as SeededFlow).data,
      }),
    );
    const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt);

    try {
      const res = await request(httpServer(app))
        .post(`/organizations/${org.organizationId}/runs/${parent.flowRunId}/rerun`)
        .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
        .send({ inputs: { v1: { value: 'new' } } })
        .expect(201);

      const child = await repo.findOneOrFail({
        where: { flowRunId: jsonBody<RunCreated>(res).flowRunId },
      });
      expect(child.inputs).toEqual({ v1: { value: 'new' } });
    } finally {
      await deleteSeededOrg(ds, org.organizationId);
      await deleteBootstrappedUser(ds, bootstrapped);
    }
  });

  it('rejects with 404 when parent run is in a different org', async () => {
    const { org: orgA } = await seedOrgAndFlow(ds);
    const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
    const repo = ds.getRepository(FlowRun);
    const parentB = await repo.save(
      repo.create({
        organizationId: orgB.organizationId,
        flowId: flowB.flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 3,
        maxRetries: 3,
        autoRetry: true,
        inputs: {},
        flowSnapshot: (flowB as SeededFlow).data,
      }),
    );
    const bootstrapped = await bootstrapTestUser(ds, orgA.organizationId, jwt);

    try {
      await request(httpServer(app)).post(`/organizations/${orgA.organizationId}/runs/${parentB.flowRunId}/rerun`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).send({}).expect(404);
    } finally {
      await deleteBootstrappedUser(ds, bootstrapped);
      await deleteSeededOrg(ds, orgA.organizationId);
      await deleteSeededOrg(ds, orgB.organizationId);
    }
  });
});
