import { JwtService } from '@nestjs/jwt';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { FlowRun, PermissionENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap';

/**
 * e2e for the Data Mapper upstream-source endpoint. Spec:
 * meta/docs/superpowers/specs/2026-05-16-data-mapper-upstream-source-design.md
 *
 * Uses direct FlowRun INSERT (per the e2e-direct-INSERT convention) so the
 * test asserts on persisted state without racing the BullMQ worker.
 */
describe('FlowLatestVertexOutput (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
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

  describe('GET /flows/:flowId/vertices/:vertexId/latest-output', () => {
    it('returns the most recent run output for the requested vertex', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);

      // Older run
      await seedRun(org.organizationId, flow.flowId, {
        finishedAt: new Date('2026-05-10T10:00:00Z'),
        result: { outputs: { 'agent-v1': { response: 'old' } } },
      });
      // Newer run — should win
      const newer = await seedRun(org.organizationId, flow.flowId, {
        finishedAt: new Date('2026-05-15T12:00:00Z'),
        result: { outputs: { 'agent-v1': { response: 'hello world' } } },
      });

      try {
        const res = await request(app.getHttpServer())
          .get(`/organizations/${org.organizationId}/flows/${flow.flowId}/vertices/agent-v1/latest-output`)
          .set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({
          flowRunId: newer.flowRunId,
          output: { response: 'hello world' },
          capturedAt: '2026-05-15T12:00:00.000Z',
        });
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns null envelope when no run has produced output for the vertex', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      // Seed a run that only has output for a different vertex
      await seedRun(org.organizationId, flow.flowId, {
        result: { outputs: { 'other-vertex': { foo: 1 } } },
      });

      try {
        const res = await request(app.getHttpServer())
          .get(`/organizations/${org.organizationId}/flows/${flow.flowId}/vertices/missing-vertex/latest-output`)
          .set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ flowRunId: null, output: null, capturedAt: null });
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('does not leak across organizations', async () => {
      const { org: orgA, flow: flowA } = await seedOrgAndFlow(ds);
      const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, orgA.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      // Different-org run on the OTHER org's flow. Same flowId would be a
      // dangling cross-tenant ref the FK doesn't allow; the right negative
      // test is that orgA querying orgB's flow returns nothing even when
      // the caller knows orgB's flowId.
      await seedRun(orgB.organizationId, flowB.flowId, {
        result: { outputs: { 'v-1': { secret: 'cross-org' } } },
      });

      try {
        // orgA caller asking about orgB's flowId — server should reject path-
        // params mismatch by returning the null envelope (org-scoped query).
        const res = await request(app.getHttpServer())
          .get(`/organizations/${orgA.organizationId}/flows/${flowB.flowId}/vertices/v-1/latest-output`)
          .set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ flowRunId: null, output: null, capturedAt: null });
        // Also assert: caller on its own org+flow sees null (no run exists).
        const ownRes = await request(app.getHttpServer())
          .get(`/organizations/${orgA.organizationId}/flows/${flowA.flowId}/vertices/v-1/latest-output`)
          .set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(ownRes.status).toBe(200);
        expect(ownRes.body).toEqual({ flowRunId: null, output: null, capturedAt: null });
      } finally {
        await deleteSeededOrg(ds, orgA.organizationId);
        await deleteSeededOrg(ds, orgB.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 403 without FLOW_READ', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, []);

      try {
        const res = await request(app.getHttpServer())
          .get(`/organizations/${org.organizationId}/flows/${flow.flowId}/vertices/v-1/latest-output`)
          .set('Authorization', `Bearer ${bootstrapped.accessToken}`);
        expect(res.status).toBe(403);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 401 without auth', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      try {
        const res = await request(app.getHttpServer())
          .get(`/organizations/${org.organizationId}/flows/${flow.flowId}/vertices/v-1/latest-output`);
        expect(res.status).toBe(401);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
      }
    });
  });
});
