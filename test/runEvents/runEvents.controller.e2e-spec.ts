import { JwtService } from '@nestjs/jwt';
import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { Test } from '@nestjs/testing';
import { FlowRun, PermissionENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Redis } from 'ioredis';
import { AppModule } from '../../src/app.module.js';
import { IB_REDIS_CLIENT } from '../../src/runEvents/services/runEvents.service.js';
import { RUN_EVENTS_STREAM_KEY } from '../../src/runEvents/services/runEventsConsumer.service.js';
import { httpServer } from '../helpers/http.js';
import { EMPTY_FLOW_GRAPH, seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { bootstrapTestUser, deleteBootstrappedUser } from '../helpers/authBootstrap.js';

/**
 * Helper to seed a FlowRun row for testing. Returns the created flowRunId.
 */
async function seedFlowRun(ds: DataSource, orgId: string, flowId: string, snapshot: FlowRun['flowSnapshot']): Promise<FlowRun> {
  const repo = ds.getRepository(FlowRun);
  return repo.save(
    repo.create({
      organizationId: orgId,
      flowId,
      status: RunStatusENUM.RUNNING,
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

describe('RunEvents endpoints (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let redis: Redis;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    jwt = app.get(JwtService);
    ds = app.get(DataSource);
    // Get the Redis client from the RunEventsModule provider
    redis = moduleRef.get<Redis>(IB_REDIS_CLIENT, { strict: false });
  });

  afterAll(async () => {
    // Force-close lingering SSE sockets so app.close() can't hang on a half-open
    // /events stream connection (intermittent afterAll hook timeout otherwise).
    if (app) (httpServer(app) as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await app?.close();
  });

  // ---------------------------------------------------------------------------
  // GET /organizations/:orgId/runs/:flowRunId/events
  // ---------------------------------------------------------------------------

  describe('GET /organizations/:orgId/runs/:flowRunId/events', () => {
    it('returns 401 without auth', async () => {
      await request(httpServer(app)).get('/organizations/00000000-0000-0000-0000-000000000000/runs/00000000-0000-0000-0000-000000000001/events').expect(401);
    });

    it('returns 403 with auth but no FLOW_READ permission', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const run = await seedFlowRun(ds, org.organizationId, flow.flowId, EMPTY_FLOW_GRAPH);
      // Bootstrap with empty permissions (no FLOW_READ)
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, []);

      try {
        await request(httpServer(app)).get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/events`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(403);
      } finally {
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 404 for cross-org access even with FLOW_READ in own org (svc-flows-runs-9 — "don\'t confirm existence")', async () => {
      const { org: orgA } = await seedOrgAndFlow(ds);
      const { org: orgB, flow: flowB } = await seedOrgAndFlow(ds);
      const runB = await seedFlowRun(ds, orgB.organizationId, flowB.flowId, EMPTY_FLOW_GRAPH);
      // Bootstrap with FLOW_READ only in orgA
      const bootstrapped = await bootstrapTestUser(ds, orgA.organizationId, jwt, [PermissionENUM.FLOW_READ]);

      try {
        // Try to access orgB's run using orgA's token: the ownership check finds no
        // run in orgA → 404 (standardized with the runs detail/list paths).
        await request(httpServer(app)).get(`/organizations/${orgA.organizationId}/runs/${runB.flowRunId}/events`).set('Authorization', `Bearer ${bootstrapped.accessToken}`).expect(404);
      } finally {
        await deleteSeededOrg(ds, orgA.organizationId);
        await deleteSeededOrg(ds, orgB.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });

    it('returns 200 with correct SSE headers and streams pre-seeded events', async () => {
      const { org, flow } = await seedOrgAndFlow(ds);
      const run = await seedFlowRun(ds, org.organizationId, flow.flowId, EMPTY_FLOW_GRAPH);
      const bootstrapped = await bootstrapTestUser(ds, org.organizationId, jwt, [PermissionENUM.FLOW_READ]);

      // svc-flows-runs-7 (893fe5ea, 2026-06-04): a fresh connection with no
      // Last-Event-ID now starts at the stream TAIL (captured via XREVRANGE),
      // not cursor '0' — an O(1) fix so a fresh connection doesn't rescan the
      // whole MAXLEN-bounded shared stream. That means an event pushed BEFORE
      // the SSE GET is opened is invisible to it (the old '0'-cursor replay
      // semantics this test originally relied on no longer apply).
      //
      // There's no client-observable signal for "svc has captured its tail
      // cursor" (that happens inside pipeStream, after auth/guard evaluation
      // and one Redis round-trip — timing that varies with DB/Vault-testcontainer
      // load). A single delayed push races that unknown latency: too early and
      // XREVRANGE captures the just-pushed event's OWN id as cursor, so XREAD
      // then waits forever for something strictly newer. Instead, retry-push the
      // same event on a short interval until the request resolves — each xadd
      // mints a fresh, strictly-increasing stream id, so once svc's cursor is
      // fixed (whatever it ends up being), the next retry is guaranteed newer
      // than it and gets picked up. Robust regardless of setup latency.
      // Honor RUN_EVENTS_STREAM_KEY (test setup overrides it to a :e2e-test
      // suffix) so this test does not delete the dev/prod stream on cleanup.
      const streamKey = RUN_EVENTS_STREAM_KEY;
      const runFinishedPayload = JSON.stringify({
        type: 'run-finished',
        runId: run.flowRunId,
        ts: new Date().toISOString(),
        status: 'SUCCEEDED',
      });

      try {
        const reqPromise = request(httpServer(app))
          .get(`/organizations/${org.organizationId}/runs/${run.flowRunId}/events`)
          .set('Authorization', `Bearer ${bootstrapped.accessToken}`)
          .buffer(true)
          .parse((res, callback) => {
            let data = '';
            res.on('data', (chunk: Buffer) => {
              data += chunk.toString();
            });
            res.on('end', () => callback(null, data));
          })
          .expect(200);

        let settled = false;
        reqPromise.then(
          () => (settled = true),
          () => (settled = true),
        );
        for (let attempt = 0; attempt < 15 && !settled; attempt++) {
          await redis.xadd(streamKey, '*', 'event', runFinishedPayload);
          await Promise.race([reqPromise.catch(() => undefined), new Promise((r) => setTimeout(r, 300))]);
        }

        const res = await reqPromise;

        // Verify SSE headers
        expect(res.headers['content-type']).toMatch('text/event-stream');
        expect(res.headers['cache-control']).toBe('no-cache, no-transform');

        // Verify SSE framing in body — custom parser puts data in res.body (as string)
        const body = res.body as string;
        expect(body).toContain('event: run-finished');
        expect(body).toContain(`data: ${runFinishedPayload}`);
      } finally {
        await redis.del(streamKey);
        await deleteSeededOrg(ds, org.organizationId);
        await deleteBootstrappedUser(ds, bootstrapped);
      }
    });
  });
});
