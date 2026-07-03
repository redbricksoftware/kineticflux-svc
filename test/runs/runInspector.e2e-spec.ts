import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { FlowRun, PermissionENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module.js';
import { httpServer } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';

describe('RunInspector (e2e)', () => {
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

  async function seedRun(orgId: string, flowId: string, overrides: Partial<FlowRun>): Promise<FlowRun> {
    const repo = ds.getRepository(FlowRun);
    return repo.save(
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
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        ...overrides,
      }),
    );
  }

  describe('GET /vertices/:vertexId/output', () => {
    it('returns 200 with the seeded output', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      const run = await seedRun(org.organizationId, flow.flowId, {
        status: RunStatusENUM.SUCCEEDED,
        result: { outputs: { 'v-1': { ok: true, count: 3 } } },
      });

      try {
        const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/vertices/v-1/output`).set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ output: { ok: true, count: 3 } });
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 200 with { output: { response: "..." } } for an Agent vertex (regression: per-input-handles plan Task 3)', async () => {
      // Mirrors the executor → worker persistence path for AgentComponent.
      // The runner's Executor writes serializableOutputs[vertexId] =
      // { response: '<text>' } into FlowRun.result.outputs, and this endpoint
      // surfaces that exact shape. If a future change ever collapses the agent
      // payload to null (the symptom that triggered the regression test in
      // runner/tests/components/agent/agent.persistence.test.ts), this assertion
      // will catch it at the API boundary.
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      const run = await seedRun(org.organizationId, flow.flowId, {
        status: RunStatusENUM.SUCCEEDED,
        result: { outputs: { 'agent-v1': { response: 'hello world' } } },
      });

      try {
        const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/vertices/agent-v1/output`).set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ output: { response: 'hello world' } });
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 200 with { output: null } when the vertex has no output', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      const run = await seedRun(org.organizationId, flow.flowId, { result: null });

      try {
        const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/vertices/v-x/output`).set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ output: null });
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 404 for a run in another org (no enumeration leak)', async () => {
      const { org: orgA } = await seedOrgAndFlow(ds);
      const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, orgA.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      const run = await seedRun(orgB.organizationId, flowB.flowId, {
        result: { outputs: { 'v-1': { secret: true } } },
      });

      try {
        const res = await request(httpServer(app)).get(`/organizations/${orgA.organizationId}/runs/${run.flowRunId}/vertices/v-1/output`).set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(404);
      } finally {
        await deleteSeededOrg(ds, orgA.organizationId);
        await deleteSeededOrg(ds, orgB.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 403 without FLOW_READ', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, []);
      const run = await seedRun(org.organizationId, flow.flowId, {});

      try {
        const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/vertices/v-1/output`).set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(403);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 401 without auth', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const run = await seedRun(org.organizationId, flow.flowId, {});

      try {
        const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/vertices/v-1/output`);
        expect(res.status).toBe(401);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
      }
    });
  });

  describe('GET /error', () => {
    it('returns 200 with the seeded error JSON', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      const errBody = { type: 'ComponentExecutionError', message: 'boom', details: { vertexId: 'v-1', componentType: 'http_request' } };
      const run = await seedRun(org.organizationId, flow.flowId, { status: RunStatusENUM.FAILED, error: errBody });

      try {
        const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/error`).set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ error: errBody });
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 200 with { error: null } for a successful run', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      const run = await seedRun(org.organizationId, flow.flowId, { status: RunStatusENUM.SUCCEEDED });

      try {
        const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/error`).set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ error: null });
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 404 for a run in another org', async () => {
      const { org: orgA } = await seedOrgAndFlow(ds);
      const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, orgA.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      const run = await seedRun(orgB.organizationId, flowB.flowId, { status: RunStatusENUM.FAILED, error: { type: 'X', message: 'y' } });

      try {
        const res = await request(httpServer(app)).get(`/organizations/${orgA.organizationId}/runs/${run.flowRunId}/error`).set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(404);
      } finally {
        await deleteSeededOrg(ds, orgA.organizationId);
        await deleteSeededOrg(ds, orgB.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 403 without FLOW_READ', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, []);
      const run = await seedRun(org.organizationId, flow.flowId, {});

      try {
        const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/error`).set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(403);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 401 without auth', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const run = await seedRun(org.organizationId, flow.flowId, {});

      try {
        const res = await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/error`);
        expect(res.status).toBe(401);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
      }
    });
  });
});
