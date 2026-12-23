/**
 * run-cost-fallback.e2e-spec.ts
 *
 * E2E tests for the token-svc fallback + retry cron path.
 * Covers:
 *  4. token-svc 503: usageEventId is null but costMicros > 0n (local-pricing
 *     fallback) and run.totalCostMicros equals it.
 *  5. Retry cron writeback: after 503 + sweep with 201 nock, row.usageEventId
 *     is set to the returned id.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md §8.3-8.4
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import nock from 'nock';
import { FlowRun, FlowRunVertexResult, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { IB_REDIS_CLIENT } from '../src/runEvents/services/runEvents.service.js';
import { RUN_EVENTS_STREAM_KEY } from '../src/runEvents/services/runEventsConsumer.service.js';
import { UsageEventRetrySchedule } from '../src/flowRunVertexResults/services/usage-event-retry.schedule.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { disableUpstreamNet, tokenSvcAdminNock } from './helpers/tokenSvcNock.js';
import type { Redis } from 'ioredis';

// BOOTSTRAP_PRICING for claude-sonnet-5-6: inputPerMtok=2, outputPerMtok=10
// 1000 input * 2 + 500 output * 10 = 2000 + 5000 = 7000 micros
const MODEL = 'claude-sonnet-5-6';
const PROVIDER = 'anthropic';
const INPUT_TOKENS = 1000;
const OUTPUT_TOKENS = 500;
const EXPECTED_COST_MICROS = 7_000n;

const TOKEN_SVC_USAGE_PATH = '/v1/admin/usage';

// Valid UUIDs for token-svc mock responses.
// usageEventId is stored as Postgres uuid — non-UUID strings cause QueryFailedError.
const EVT_RETRY_WRITTEN_01 = '11111111-0005-4000-a000-000000000005';

/** Default poll: 80 attempts × 100ms = 8s total (must outlast the consumer's 5s XREADGROUP BLOCK). */
const DEFAULT_POLL_ATTEMPTS = 80;
const DEFAULT_POLL_DELAY_MS = 100;

/**
 * Waits up to `attempts × delayMs` for the predicate to become truthy.
 * Throws a clear error on timeout so test failures name the root cause
 * rather than surfacing a logic assertion on stale data.
 */
async function pollUntil<T>(fn: () => Promise<T | null | undefined>, check: (v: T | null | undefined) => boolean, attempts = DEFAULT_POLL_ATTEMPTS, delayMs = DEFAULT_POLL_DELAY_MS): Promise<T | null | undefined> {
  for (let i = 0; i < attempts; i++) {
    const val = await fn();
    if (check(val)) return val;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  const val = await fn();
  if (check(val)) return val;
  throw new Error(`pollUntil timed out after ${attempts * delayMs}ms; last value: ${JSON.stringify(val)}`);
}

describe('RunEventsConsumer — token-svc fallback + retry cron (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let redis: Redis;
  let retrySchedule: UsageEventRetrySchedule;
  let usageQueue: Queue;

  let orgId: string;
  let flowId: string;

  const VERTEX_ID = 'v-fallback-test';
  const COMPONENT_ID = 'echo';

  beforeAll(async () => {
    process.env['COST_TRACKING_ENABLED'] = 'true';
    // This suite asserts the consumer + retry path, so opt back into the
    // metering subsystem that setup-env-vars defaults OFF (deleted in afterAll).
    process.env['RUN_EVENTS_CONSUMER_ENABLED'] = 'true';
    disableUpstreamNet();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = app.get(DataSource);
    redis = moduleRef.get<Redis>(IB_REDIS_CLIENT, { strict: false });
    retrySchedule = app.get(UsageEventRetrySchedule);
    usageQueue = moduleRef.get<Queue>(getQueueToken('usage-retry'), { strict: false });

    const { org, flow } = await seedOrgAndFlow(ds, {
      flowGraph: {
        nodes: [{ id: VERTEX_ID, type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    });
    orgId = org.organizationId;
    flowId = flow.flowId;
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteSeededOrg(ds, orgId).catch(() => {
      /* best-effort */
    });
    await app?.close();
    // Restore the e2e default (OFF) so subsequent suites' setup-env-vars re-applies it.
    delete process.env['RUN_EVENTS_CONSUMER_ENABLED'];
  });

  afterEach(() => {
    nock.cleanAll();
  });

  // ─── Helpers ───────────────────────────────────────────────────────────────

  async function seedRunningRun(vertexId = VERTEX_ID): Promise<string> {
    const runRepo = ds.getRepository(FlowRun);
    const run = await runRepo.save(
      runRepo.create({
        organizationId: orgId,
        flowId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: {
          nodes: [{ id: vertexId, type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID } }],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        } as FlowRun['flowSnapshot'],
      }),
    );
    return run.flowRunId;
  }

  async function pushVertexBuiltWithUsage(flowRunId: string, vertexId = VERTEX_ID): Promise<string> {
    const id = await redis.xadd(
      RUN_EVENTS_STREAM_KEY,
      '*',
      'event',
      JSON.stringify({
        type: 'vertex-built',
        runId: flowRunId,
        vertexId,
        ts: new Date().toISOString(),
        // usage is a LIST (LlmUsageWireDTO[]) since cfae976d (2026-06-05) — a
        // bare object fails the consumer's Array.isArray check silently.
        usage: [{ model: MODEL, provider: PROVIDER, inputTokens: INPUT_TOKENS, outputTokens: OUTPUT_TOKENS, cacheCreationTokens: 0, cacheReadTokens: 0 }],
      }),
    );
    if (!id) throw new Error('xadd returned null');
    return id;
  }

  /** Waits until the queue has had the first answer of token-svc for these runs, and holds the jobs for the next attempt. */
  async function firstAttemptsFailed(runs: string[]): Promise<void> {
    await pollUntil(
      () => usageQueue.getJobs(['delayed']),
      (jobs) => runs.every((run) => jobs?.some((job) => (job.data as { flowRunId: string }).flowRunId === run)),
    );
  }

  // ─── Test 4: token-svc 503 fallback ───────────────────────────────────────

  describe('token-svc 503 → local-pricing fallback', () => {
    let fallbackRunId: string;

    beforeAll(async () => {
      // token-svc returns 503 — axios validateStatus passes through ≥500 as error
      // because validateStatus only accepts <500. The 503 will flow through
      // fromUpstream → BadGatewayException, which the consumer catches and logs.
      tokenSvcAdminNock().post(TOKEN_SVC_USAGE_PATH).reply(503, { code: 'SERVICE_UNAVAILABLE', message: 'token-svc down' });

      fallbackRunId = await seedRunningRun('v-fallback-503');
      await pushVertexBuiltWithUsage(fallbackRunId, 'v-fallback-503');

      // Wait until both the row's costMicros AND the run's totalCostMicros are
      // settled. The rollup is a separate UPDATE in the same transaction as the
      // vertex upsert; polling only row.costMicros > 0 can race before the
      // FlowRun UPDATE is visible to subsequent reads.
      await pollUntil<{ row: FlowRunVertexResult | null; run: FlowRun | null }>(
        async () => {
          const row = await ds.getRepository(FlowRunVertexResult).findOne({ where: { flowRunId: fallbackRunId, vertexId: 'v-fallback-503', organizationId: orgId } });
          const run = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: fallbackRunId } });
          return { row, run };
        },
        (v) => v != null && v.row !== null && BigInt(String(v.row.costMicros ?? 0)) > 0n && v.run !== null && BigInt(String(v.run.totalCostMicros ?? 0)) > 0n,
      );
    });

    it('row.usageEventId is null when token-svc returns 503', async () => {
      const row = await ds.getRepository(FlowRunVertexResult).findOne({
        where: { flowRunId: fallbackRunId, vertexId: 'v-fallback-503', organizationId: orgId },
      });
      expect(row).not.toBeNull();
      expect(row!.usageEventId).toBeNull();
    });

    it('row.costMicros > 0n from local pricing fallback', async () => {
      const row = await ds.getRepository(FlowRunVertexResult).findOne({
        where: { flowRunId: fallbackRunId, vertexId: 'v-fallback-503', organizationId: orgId },
      });
      expect(row).not.toBeNull();
      expect(BigInt(String(row!.costMicros ?? 0))).toBe(EXPECTED_COST_MICROS);
    });

    it('run.totalCostMicros equals row.costMicros despite token-svc failure', async () => {
      const run = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: fallbackRunId } });
      expect(run).not.toBeNull();
      expect(BigInt(String(run!.totalCostMicros ?? 0))).toBe(EXPECTED_COST_MICROS);
    });
  });

  it('shows a run with a model without a price as one whose cost is not all known (web-928)', async () => {
    tokenSvcAdminNock().post(TOKEN_SVC_USAGE_PATH).reply(503, { code: 'SERVICE_UNAVAILABLE', message: 'token-svc down' });
    const flowRunId = await seedRunningRun('v-unpriced');
    const usage = [{ model: 'nobody-knows-this-model', provider: PROVIDER, inputTokens: 5, outputTokens: 5 }];
    await redis.xadd(RUN_EVENTS_STREAM_KEY, '*', 'event', JSON.stringify({ type: 'vertex-built', runId: flowRunId, vertexId: 'v-unpriced', ts: new Date().toISOString(), usage }));
    const run = await pollUntil(
      () => ds.getRepository(FlowRun).findOne({ where: { flowRunId } }),
      (r) => (r?.unpricedCallCount ?? 0) > 0,
    );
    expect(run).toMatchObject({ unpricedCallCount: 1, totalCostMicros: '0' });
    expect(await ds.getRepository(FlowRunVertexResult).findOne({ where: { flowRunId, vertexId: 'v-unpriced', organizationId: orgId } })).toMatchObject({ unpricedCallCount: 1, costMicros: '0' });
    await firstAttemptsFailed([flowRunId]);
  });

  // ─── svc-092-02: token-svc that takes long ────────────────────────────────

  it('writes the rows of later events at once while token-svc does not answer', async () => {
    tokenSvcAdminNock().persist().post(TOKEN_SVC_USAGE_PATH).delay(4_000).reply(503, { code: 'SERVICE_UNAVAILABLE', message: 'token-svc down' });
    const runs = [await seedRunningRun('v-slow'), await seedRunningRun('v-slow'), await seedRunningRun('v-slow')];

    const start = Date.now();
    for (const run of runs) await pushVertexBuiltWithUsage(run, 'v-slow');
    await pollUntil(
      () => ds.getRepository(FlowRunVertexResult).findOne({ where: { flowRunId: runs[2], vertexId: 'v-slow', organizationId: orgId } }),
      (row) => BigInt(String(row?.costMicros ?? 0)) > 0n,
    );
    expect(Date.now() - start).toBeLessThan(4_000);
    // Their answers are of this test, not of the next.
    await firstAttemptsFailed(runs);
  }, 40_000);

  // ─── Test 5: Retry cron writeback ─────────────────────────────────────────

  describe('retry cron writeback: 503 then sweep with 201', () => {
    let retryRunId: string;

    beforeAll(async () => {
      // First delivery: token-svc is down
      tokenSvcAdminNock().post(TOKEN_SVC_USAGE_PATH).reply(503, { code: 'SERVICE_UNAVAILABLE', message: 'token-svc down' });

      retryRunId = await seedRunningRun('v-retry-503');
      await pushVertexBuiltWithUsage(retryRunId, 'v-retry-503');

      // Wait until both the vertex row AND the run's rollup are committed
      // (same race guard as Test 4 — rollup is a separate statement in the txn).
      await pollUntil<{ row: FlowRunVertexResult | null; run: FlowRun | null }>(
        async () => {
          const row = await ds.getRepository(FlowRunVertexResult).findOne({ where: { flowRunId: retryRunId, vertexId: 'v-retry-503', organizationId: orgId } });
          const run = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: retryRunId } });
          return { row, run };
        },
        (v) => v != null && v.row !== null && BigInt(String(v.row.costMicros ?? 0)) > 0n && v.run !== null && BigInt(String(v.run.totalCostMicros ?? 0)) > 0n,
      );

      await firstAttemptsFailed([retryRunId]);

      // Verify the row has null usageEventId before the sweep
      const rowBefore = await ds.getRepository(FlowRunVertexResult).findOne({
        where: { flowRunId: retryRunId, vertexId: 'v-retry-503', organizationId: orgId },
      });
      expect(rowBefore?.usageEventId).toBeNull();

      // Nock 201 for the retry sweep with .times(100) so it handles every row the
      // sweep finds (stale null-usageEventId rows from prior test runs in the same DB
      // would otherwise exhaust a single-use interceptor and throw Nock: No match).
      // afterEach's nock.cleanAll() removes unused interceptors after the test.
      tokenSvcAdminNock().post(TOKEN_SVC_USAGE_PATH).times(100).reply(201, { id: EVT_RETRY_WRITTEN_01, replayed: false, costCents: '0.7', costUsd: '0.00700000' });

      // The cron leaves a row alone while the jobs of the queue may still be at work on it.
      await retrySchedule.sweep();
      const early = await ds.getRepository(FlowRunVertexResult).findOne({ where: { flowRunId: retryRunId, vertexId: 'v-retry-503', organizationId: orgId } });
      expect(early?.usageEventId).toBeNull();
      await ds.query(`UPDATE "flow_run_vertex_results" SET "updatedAt" = NOW() - interval '41 minutes' WHERE "flowRunId" = $1`, [retryRunId]);

      // Trigger the cron directly (don't wait 5 minutes)
      await retrySchedule.sweep();
    });

    it('row.usageEventId is set after the retry sweep succeeds', async () => {
      const row = await ds.getRepository(FlowRunVertexResult).findOne({
        where: { flowRunId: retryRunId, vertexId: 'v-retry-503', organizationId: orgId },
      });
      expect(row).not.toBeNull();
      expect(row!.usageEventId).toBe(EVT_RETRY_WRITTEN_01);
    });

    it('row.costMicros remains > 0n after the retry sweep', async () => {
      const row = await ds.getRepository(FlowRunVertexResult).findOne({
        where: { flowRunId: retryRunId, vertexId: 'v-retry-503', organizationId: orgId },
      });
      expect(row).not.toBeNull();
      expect(BigInt(String(row!.costMicros ?? 0))).toBe(EXPECTED_COST_MICROS);
    });

    it('run.totalCostMicros is unchanged after the retry sweep (no double-count)', async () => {
      const run = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: retryRunId } });
      expect(run).not.toBeNull();
      // totalCostMicros was already accumulated on first delivery; sweep only
      // writes back usageEventId, it does NOT re-accumulate cost.
      expect(BigInt(String(run!.totalCostMicros ?? 0))).toBe(EXPECTED_COST_MICROS);
    });
  });
});
