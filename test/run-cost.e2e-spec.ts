/**
 * run-cost.e2e-spec.ts
 *
 * E2E tests for the runtime LLM usage persistence pipeline (happy path).
 * Covers:
 *  1. Happy path: vertex-built with usage → costMicros > 0n, usageEventId set,
 *     run.totalCostMicros equals row costMicros, appliedEventSeqs has the seq.
 *  2. Idempotent replay: same eventSeq twice → totalCostMicros unchanged, single-element array.
 *  3. Loop accumulation: same vertexId, two distinct eventSeqs → costs sum cleanly,
 *     appliedEventSeqs has both seqs.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md §8.3-8.4
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import nock from 'nock';
import { FlowRun, FlowRunVertexResult, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { IB_REDIS_CLIENT } from '../src/runEvents/services/runEvents.service.js';
import { RUN_EVENTS_STREAM_KEY, parseEventSeqFromStreamId } from '../src/runEvents/services/runEventsConsumer.service.js';
import { FlowRunVertexResultService } from '../src/flowRunVertexResults/services/flowRunVertexResult.service.js';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures.js';
import { disableUpstreamNet, tokenSvcAdminNock } from './helpers/tokenSvcNock.js';
import type { Redis } from 'ioredis';

// BOOTSTRAP_PRICING for claude-sonnet-4-6: inputPerMtok=3.0, outputPerMtok=15.0
// 1000 input * 3 + 500 output * 15 = 3000 + 7500 = 10500 micros
const MODEL = 'claude-sonnet-4-6';
const PROVIDER = 'anthropic';
const INPUT_TOKENS = 1000;
const OUTPUT_TOKENS = 500;
const EXPECTED_COST_MICROS = 10500n; // (1000 * 3) + (500 * 15) — integer math, no rounding needed

const TOKEN_SVC_USAGE_PATH = '/v1/admin/usage';

// Valid UUIDs for token-svc mock responses.
// usageEventId is stored as Postgres uuid — non-UUID strings cause QueryFailedError.
const EVT_HAPPY_01 = '11111111-0001-4000-a000-000000000001';
const EVT_IDEMPOTENT_01 = '11111111-0002-4000-a000-000000000002';
const EVT_LOOP_01 = '11111111-0003-4000-a000-000000000003';
const EVT_LOOP_02 = '11111111-0004-4000-a000-000000000004';

/** Default poll: 80 attempts × 100ms = 8s total (must outlast the consumer's 5s XREADGROUP BLOCK). */
const DEFAULT_POLL_ATTEMPTS = 80;
const DEFAULT_POLL_DELAY_MS = 100;

/** Loop-accumulation poll: 150 attempts × 100ms = 15s total (two events must process sequentially). */
const LOOP_POLL_ATTEMPTS = 150;
const LOOP_POLL_DELAY_MS = 100;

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

describe('RunEventsConsumer — cost persistence (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let redis: Redis;

  let orgId: string;
  let flowId: string;
  let flowRunId: string;

  // Populated during seedOrgAndFlow — needs a node in the snapshot
  // so FlowRunSnapshotCache can map vertexId → componentId.
  const VERTEX_ID = 'v-cost-test';
  const COMPONENT_ID = 'echo';

  beforeAll(async () => {
    process.env['COST_TRACKING_ENABLED'] = 'true';
    // This suite asserts the consumer path, so opt back into the metering
    // subsystem that setup-env-vars defaults OFF (deleted in afterAll).
    process.env['RUN_EVENTS_CONSUMER_ENABLED'] = 'true';
    disableUpstreamNet();

    // Pre-delete the e2e-isolated Redis stream BEFORE app boot so the consumer
    // starts fresh (no stale events / consumer groups from previous test suites).
    // Any previous suite's consumer that is still draining will get NOGROUP on
    // its next XREADGROUP call and stop consuming from this stream.
    // Pre-existing ESM-interop quirk: `(await import('ioredis')).default` is not
    // seen as constructable by tsc; the named `Redis` export is the robust form.
    const preCleanRedis = new (await import('ioredis')).Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
    await preCleanRedis.del(RUN_EVENTS_STREAM_KEY).catch(() => {});
    await preCleanRedis.quit().catch(() => {});

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = app.get(DataSource);
    redis = moduleRef.get<Redis>(IB_REDIS_CLIENT, { strict: false });

    // Seed org + flow with a snapshot node matching our VERTEX_ID
    const { org, flow } = await seedOrgAndFlow(ds, {
      flowGraph: {
        nodes: [{ id: VERTEX_ID, type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    });
    orgId = org.organizationId;
    flowId = flow.flowId;

    // Seed a RUNNING FlowRun
    flowRunId = await seedRunningRun(ds, orgId, flowId, VERTEX_ID, COMPONENT_ID);
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteSeededOrg(ds, orgId).catch(() => {
      /* best-effort */
    });
    // Clean up the e2e-isolated Redis stream so stale events don't pollute
    // subsequent suite runs. Without this, unprocessed entries from one run
    // remain in the stream and can consume nock interceptors set for a future
    // test, causing intermittent usageEventId=null failures in the full suite.
    try {
      await redis.del(RUN_EVENTS_STREAM_KEY);
    } catch {
      /* best-effort */
    }
    await app?.close();
    // Restore the e2e default (OFF) so subsequent suites' setup-env-vars re-applies it.
    delete process.env['RUN_EVENTS_CONSUMER_ENABLED'];
  });

  afterEach(() => {
    nock.cleanAll();
  });

  // ─── Helper ────────────────────────────────────────────────────────────────

  function buildUsageEvent(overrides: { vertexId?: string; runId?: string } = {}): string {
    return JSON.stringify({
      type: 'vertex-built',
      runId: overrides.runId ?? flowRunId,
      vertexId: overrides.vertexId ?? VERTEX_ID,
      ts: new Date().toISOString(),
      usage: {
        model: MODEL,
        provider: PROVIDER,
        inputTokens: INPUT_TOKENS,
        outputTokens: OUTPUT_TOKENS,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
    });
  }

  async function pushEvent(payload: string): Promise<string> {
    const id = await redis.xadd(RUN_EVENTS_STREAM_KEY, '*', 'event', payload);
    if (!id) throw new Error('xadd returned null id');
    return id;
  }

  async function getVertexRow(vId = VERTEX_ID): Promise<FlowRunVertexResult | null> {
    return ds.getRepository(FlowRunVertexResult).findOne({
      where: { flowRunId, vertexId: vId, organizationId: orgId },
    });
  }

  async function getFlowRun(): Promise<FlowRun | null> {
    return ds.getRepository(FlowRun).findOne({ where: { flowRunId } });
  }

  // ─── Test 1: Happy path ────────────────────────────────────────────────────

  describe('happy path: vertex-built with usage', () => {
    let streamId: string;

    beforeAll(async () => {
      // Nock: token-svc returns 201 with a fake event id
      tokenSvcAdminNock().post(TOKEN_SVC_USAGE_PATH).reply(201, { id: EVT_HAPPY_01, replayed: false, costCents: '0.0105', costUsd: '0.00001050' });

      streamId = await pushEvent(buildUsageEvent());
    });

    it('row.costMicros > 0n after the consumer processes the entry', async () => {
      const row = await pollUntil(
        () => getVertexRow(),
        (r) => r != null && r.costMicros !== null && BigInt(String(r.costMicros)) > 0n,
      );

      expect(row).not.toBeNull();
      expect(BigInt(String(row!.costMicros))).toBe(EXPECTED_COST_MICROS);
    });

    it('row.usageEventId is set to the token-svc response id', async () => {
      const row = await pollUntil(
        () => getVertexRow(),
        (r) => r != null && r.usageEventId !== null,
      );
      expect(row!.usageEventId).toBe(EVT_HAPPY_01);
    });

    it('run.totalCostMicros equals row.costMicros', async () => {
      const run = await pollUntil(
        () => getFlowRun(),
        (r) => r != null && BigInt(String(r.totalCostMicros ?? 0)) >= EXPECTED_COST_MICROS,
      );
      expect(BigInt(String(run!.totalCostMicros ?? 0))).toBe(EXPECTED_COST_MICROS);
    });

    it('appliedEventSeqs contains the eventSeq from the stream id', async () => {
      // parseEventSeqFromStreamId encodes the stream id as ms * 1e5 + counter
      // (e.g. "1780337210619-0" → "178033721061900000"). The raw ms timestamp
      // stored in split('-')[0] will never match the stored bigint.
      const seq = parseEventSeqFromStreamId(streamId);
      const row = await pollUntil(
        () => getVertexRow(),
        (r) => {
          if (!r) return false;
          const seqs = r.appliedEventSeqs ?? [];
          return seqs.map((s) => String(s)).includes(seq);
        },
      );
      expect(row).not.toBeNull();
      expect(row!.appliedEventSeqs).not.toBeNull();
      const seqs = (row!.appliedEventSeqs as unknown as string[] | bigint[]) ?? [];
      const seqStrings = seqs.map((s) => String(s));
      expect(seqStrings).toContain(seq);
    });
  });

  // ─── Test 2: Idempotent replay ─────────────────────────────────────────────

  describe('idempotent replay: same eventSeq delivered twice', () => {
    let firstStreamId: string;
    let replayRunId: string;

    beforeAll(async () => {
      // Start with a fresh run row for this sub-suite to avoid polluting the
      // happy-path run's totalCostMicros. We re-use orgId/flowId but mint a
      // separate FlowRun.
      replayRunId = await seedRunningRun(ds, orgId, flowId, 'v-idempotent', COMPONENT_ID);

      // Nock two calls: both succeed so the second delivery also hits token-svc
      // but the SQL-level dedup guard prevents double-counting.
      tokenSvcAdminNock().post(TOKEN_SVC_USAGE_PATH).twice().reply(201, { id: EVT_IDEMPOTENT_01, replayed: false, costCents: '0.0105', costUsd: '0.00001050' });

      const payload = JSON.stringify({
        type: 'vertex-built',
        runId: replayRunId,
        vertexId: 'v-idempotent',
        ts: new Date().toISOString(),
        usage: {
          model: MODEL,
          provider: PROVIDER,
          inputTokens: INPUT_TOKENS,
          outputTokens: OUTPUT_TOKENS,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
        },
      });

      // Push first delivery; wait for appliedEventSeqs to have length 1
      // (not just usageEventId — the FlowRun rollup is a separate statement
      // in the same transaction; waiting for the array ensures the full txn settled).
      firstStreamId = await pushEvent(payload);
      await pollUntil(
        () => ds.getRepository(FlowRunVertexResult).findOne({ where: { flowRunId: replayRunId, vertexId: 'v-idempotent', organizationId: orgId } }),
        (r) => {
          if (!r) return false;
          const seqs = r.appliedEventSeqs ?? [];
          return seqs.length >= 1;
        },
      );

      // Simulate a replay: to test TRUE idempotency (same seq), we call
      // upsertWithCost with the SAME eventSeq directly via the service.
      // The consumer path uses stream-id ms as seq; the re-deliver scenario
      // is covered by the reaper sweep or by out-of-order entries with the
      // same eventSeq.
      const svc = app.get(FlowRunVertexResultService);

      // parseEventSeqFromStreamId encodes ms * 1e5 + counter — must match exactly
      // what the consumer stored for the dedup guard to recognize this as a replay.
      const seq = parseEventSeqFromStreamId(firstStreamId);
      // Call upsertWithCost with the SAME eventSeq again (simulate second delivery)
      await svc.upsertWithCost({
        organizationId: orgId,
        flowRunId: replayRunId,
        vertexId: 'v-idempotent',
        loopVertexId: null,
        iterationIndex: null,
        iterationTotal: null,
        componentId: COMPONENT_ID,
        componentVersion: null,
        vendor: null,
        status: VertexResultStatusENUM.BUILT,
        startedAt: null,
        finishedAt: new Date(),
        inputSummary: null,
        outputSummary: null,
        error: null,
        skipReason: null,
        reusedFromRunId: null,
        eventSeq: seq,
        usage: {
          costMicros: EXPECTED_COST_MICROS,
          usageEventId: EVT_IDEMPOTENT_01,
          inputTokens: INPUT_TOKENS,
          outputTokens: OUTPUT_TOKENS,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          modelSlug: MODEL,
          providerSlug: PROVIDER,
          usageOccurredAt: new Date(),
        },
      });
    });

    it('run.totalCostMicros is not double-counted after replay', async () => {
      // Poll for the run to have totalCostMicros settled before asserting.
      const run = await pollUntil(
        () => ds.getRepository(FlowRun).findOne({ where: { flowRunId: replayRunId } }),
        (r) => r != null && BigInt(String(r.totalCostMicros ?? 0)) > 0n,
      );
      expect(run).not.toBeNull();
      // totalCostMicros must equal exactly one application of EXPECTED_COST_MICROS
      expect(BigInt(String(run!.totalCostMicros ?? 0))).toBe(EXPECTED_COST_MICROS);
    });

    it('appliedEventSeqs remains single-element after replay of the same seq', async () => {
      const row = await ds.getRepository(FlowRunVertexResult).findOne({
        where: { flowRunId: replayRunId, vertexId: 'v-idempotent', organizationId: orgId },
      });
      expect(row).not.toBeNull();
      expect(row!.appliedEventSeqs).not.toBeNull();
      const seqs = row!.appliedEventSeqs ?? [];
      expect(seqs).toHaveLength(1);
    });
  });

  // ─── Test 3: Loop accumulation ─────────────────────────────────────────────

  describe('Loop accumulation: two vertex-built events with same vertexId, different seqs', () => {
    let loopRunId: string;
    let seq1: string;
    let seq2: string;

    beforeAll(async () => {
      loopRunId = await seedRunningRun(ds, orgId, flowId, 'v-loop', COMPONENT_ID);

      // Nock two calls for two distinct token-svc events
      tokenSvcAdminNock().post(TOKEN_SVC_USAGE_PATH).reply(201, { id: EVT_LOOP_01, replayed: false, costCents: '0.0105', costUsd: '0.00001050' });
      tokenSvcAdminNock().post(TOKEN_SVC_USAGE_PATH).reply(201, { id: EVT_LOOP_02, replayed: false, costCents: '0.0105', costUsd: '0.00001050' });

      const payload = (ts: string) =>
        JSON.stringify({
          type: 'vertex-built',
          runId: loopRunId,
          vertexId: 'v-loop',
          ts,
          usage: { model: MODEL, provider: PROVIDER, inputTokens: INPUT_TOKENS, outputTokens: OUTPUT_TOKENS, cacheCreationTokens: 0, cacheReadTokens: 0 },
        });

      // Push first event
      const id1 = await redis.xadd(RUN_EVENTS_STREAM_KEY, '*', 'event', payload(new Date().toISOString()));
      if (!id1) throw new Error('xadd 1 returned null');
      // parseEventSeqFromStreamId encodes ms * 1e5 + counter — must match what the consumer stores.
      seq1 = parseEventSeqFromStreamId(id1);

      // Wait at least 2ms to guarantee different millisecond-based stream id
      // (parseEventSeqFromStreamId uses the ms portion as the dedup key).
      // 150ms gives ample margin and matches real loop timing.
      await new Promise((r) => setTimeout(r, 150));

      const id2 = await redis.xadd(RUN_EVENTS_STREAM_KEY, '*', 'event', payload(new Date().toISOString()));
      if (!id2) throw new Error('xadd 2 returned null');
      seq2 = parseEventSeqFromStreamId(id2);

      // Wait until both seqs land in appliedEventSeqs
      await pollUntil(
        () => ds.getRepository(FlowRunVertexResult).findOne({ where: { flowRunId: loopRunId, vertexId: 'v-loop', organizationId: orgId } }),
        (r) => {
          if (!r) return false;
          const seqs = r.appliedEventSeqs ?? [];
          return seqs.length >= 2;
        },
        LOOP_POLL_ATTEMPTS,
        LOOP_POLL_DELAY_MS,
      );
    });

    it('row.costMicros equals the sum of both loop iterations', async () => {
      const row = await ds.getRepository(FlowRunVertexResult).findOne({
        where: { flowRunId: loopRunId, vertexId: 'v-loop', organizationId: orgId },
      });
      expect(row).not.toBeNull();
      expect(BigInt(String(row!.costMicros))).toBe(EXPECTED_COST_MICROS * 2n);
    });

    it('run.totalCostMicros equals the sum of both loop iterations', async () => {
      const run = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: loopRunId } });
      expect(run).not.toBeNull();
      expect(BigInt(String(run!.totalCostMicros ?? 0))).toBe(EXPECTED_COST_MICROS * 2n);
    });

    it('appliedEventSeqs contains both distinct seqs', async () => {
      const row = await ds.getRepository(FlowRunVertexResult).findOne({
        where: { flowRunId: loopRunId, vertexId: 'v-loop', organizationId: orgId },
      });
      expect(row).not.toBeNull();
      expect(row!.appliedEventSeqs).not.toBeNull();
      const seqs = row!.appliedEventSeqs ?? [];
      const seqStrings = seqs.map((s) => String(s));
      expect(seqStrings).toContain(String(seq1));
      expect(seqStrings).toContain(String(seq2));
      expect(seqStrings).toHaveLength(2);
    });
  });
});

// ─── Shared seed helper ──────────────────────────────────────────────────────

async function seedRunningRun(ds: DataSource, orgId: string, flowId: string, vertexId: string, componentId: string): Promise<string> {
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
        nodes: [{ id: vertexId, type: 'component', position: { x: 0, y: 0 }, data: { componentId } }],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      } as FlowRun['flowSnapshot'],
    }),
  );
  return run.flowRunId;
}
