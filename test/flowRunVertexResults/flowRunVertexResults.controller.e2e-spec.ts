import { JwtService } from '@nestjs/jwt';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  FlowRun,
  FlowRunVertexResult,
  PermissionENUM,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  VertexResultStatusENUM,
} from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { EMPTY_FLOW_GRAPH, seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap';

async function seedFlowRun(ds: DataSource, orgId: string, flowId: string): Promise<FlowRun> {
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
      autoRetry: false,
      inputs: {},
      flowSnapshot: EMPTY_FLOW_GRAPH,
    }),
  );
}

async function seedVertexResult(
  ds: DataSource,
  orgId: string,
  flowRunId: string,
  vertexId: string,
  componentId: string,
  status: VertexResultStatusENUM,
  eventSeq: string,
): Promise<void> {
  // Use raw SQL because the entity's bigint eventSeq round-trip via TypeORM
  // would coerce through the bigint→string serializer; the test wants to
  // pin specific eventSeq values for ORDER BY assertions.
  const repo = ds.getRepository(FlowRunVertexResult);
  await repo.query(
    `
    INSERT INTO "flow_run_vertex_results" (
      "organizationId","flowRunId","vertexId","componentId","vendor",
      "status","eventSeq"
    ) VALUES ($1, $2, $3, $4, $5, $6, $7::bigint)
    `,
    [orgId, flowRunId, vertexId, componentId, componentId.split('.')[0] ?? null, status, eventSeq],
  );
}

describe('FlowRunVertexResults endpoints (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    jwt = app.get(JwtService);
    ds = app.get(DataSource);
  });

  afterAll(async () => {
    await app?.close();
  });

  describe('GET /organizations/:orgId/runs/:flowRunId/vertex-results', () => {
    it('returns 401 without auth', async () => {
      await request(app.getHttpServer())
        .get('/organizations/00000000-0000-0000-0000-000000000000/runs/00000000-0000-0000-0000-000000000001/vertex-results')
        .expect(401);
    });

    it('returns 403 with auth but no FLOW_READ permission', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const run = await seedFlowRun(ds, org.organizationId, flow.flowId);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, []);
      try {
        await request(app.getHttpServer())
          .get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/vertex-results`)
          .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
          .expect(403);
      } finally {
        await ds.getRepository(FlowRunVertexResult).delete({ flowRunId: run.flowRunId });
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 403 for cross-org access even with FLOW_READ in own org', async () => {
      const { org: orgA } = await seedOrgAndFlow(ds);
      const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
      const runB = await seedFlowRun(ds, orgB.organizationId, flowB.flowId);
      const bootstrapped = await bootstrapTestUser(ds, orgA.organizationId, jwt, [PermissionENUM.FLOW_READ]);

      try {
        await request(app.getHttpServer())
          .get(`/organizations/${orgA.organizationId}/runs/${runB.flowRunId}/vertex-results`)
          .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
          .expect(403);
      } finally {
        await ds.getRepository(FlowRunVertexResult).delete({ flowRunId: runB.flowRunId });
        await deleteSeededOrg(ds, orgA.organizationId);
        await deleteSeededOrg(ds, orgB.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns the rows for a run, ordered by eventSeq ASC', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const run = await seedFlowRun(ds, org.organizationId, flow.flowId);
      // Seed three rows in non-monotonic insert order; the endpoint must
      // return them ordered by eventSeq ascending.
      await seedVertexResult(ds, org.organizationId, run.flowRunId, 'v3', 'http.get', VertexResultStatusENUM.BUILT, '300');
      await seedVertexResult(ds, org.organizationId, run.flowRunId, 'v1', 'slack.postMessage', VertexResultStatusENUM.BUILT, '100');
      await seedVertexResult(ds, org.organizationId, run.flowRunId, 'v2', 'http.post', VertexResultStatusENUM.FAILED, '200');

      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);
      try {
        const res = await request(app.getHttpServer())
          .get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/vertex-results`)
          .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
          .expect(200);

        const body = res.body as Array<{ vertexId: string; componentId: string; vendor: string | null; status: VertexResultStatusENUM; eventSeq: string }>;
        expect(body).toHaveLength(3);
        expect(body.map((r) => r.vertexId)).toEqual(['v1', 'v2', 'v3']);
        expect(body[0].componentId).toBe('slack.postMessage');
        expect(body[0].vendor).toBe('slack');
        expect(body[1].status).toBe(VertexResultStatusENUM.FAILED);
        // eventSeq is bigint serialized as string per pg-bigint convention
        expect(body[0].eventSeq).toBe('100');

        // Cache-Control header per spec §11.5
        expect(res.headers['cache-control']).toBe('private, max-age=15');
      } finally {
        await ds.getRepository(FlowRunVertexResult).delete({ flowRunId: run.flowRunId });
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });
  });
});
