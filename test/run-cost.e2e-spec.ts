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
import { FlowRun, FlowRunVertexResult, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module';
import { IB_REDIS_CLIENT } from '../src/runEvents/services/runEvents.service';
import { RUN_EVENTS_STREAM_KEY, RUN_EVENTS_CONSUMER_GROUP } from '../src/runEvents/services/runEventsConsumer.service';
import { seedOrgAndFlow, deleteSeededOrg } from './helpers/seedFixtures';
import { disableUpstreamNet, tokenSvcAdminNock } from './helpers/tokenSvcNock';
import type { Redis } from 'ioredis';

// BOOTSTRAP_PRICING for claude-sonnet-4-6: inputPerMtok=3.0, outputPerMtok=15.0
// 1000 input * 3 + 500 output * 15 = 3000 + 7500 = 10500 micros
const MODEL = 'claude-sonnet-4-6';
const PROVIDER = 'anthropic';
const INPUT_TOKENS = 1000;
const OUTPUT_TOKENS = 500;
const EXPECTED_COST_MICROS = 10500n; // (1000 * 3) + (500 * 15) — integer math, no rounding needed

const TOKEN_SVC_USAGE_PATH = '/v1/admin/usage';

/** Waits up to 20 × 50ms = 1s for the predicate to become truthy. */
async function pollUntil<T>(
  fn: () => Promise<T | null | undefined>,
  check: (v: T | null | undefined) => boolean,
  attempts = 40,
  delayMs = 50,
): Promise<T | null | undefined> {
  for (let i = 0; i < attempts; i++) {
    const val = await fn();
    if (check(val)) return val;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return fn();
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
    disableUpstreamNet();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = app.get(DataSource);
    redis = moduleRef.get<Redis>(IB_REDIS_CLIENT, { strict: false });

    // Seed org + flow with a snapshot node matching our VERTEX_ID
    const { org, flow } = await seedOrgAndFlow(ds, {
      flowGraph: {
        nodes: [
          { id: VERTEX_ID, type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID } },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    });
    orgId = org.organizationId;
    flowId = flow.flowId;

    // Seed a RUNNING FlowRun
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
          nodes: [
            { id: VERTEX_ID, type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID } },
          ],
          edges: [],
          viewport: { x: 0, y: 0, zoom: 1 },
        } as FlowRun['flowSnapshot'],
      }),
    );
    flowRunId = run.flowRunId;
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await deleteSeededOrg(ds, orgId).catch(() => { /* best-effort */ });
    await app?.close();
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
      tokenSvcAdminNock()
        .post(TOKEN_SVC_USAGE_PATH)
        .reply(201, { id: 'evt-happy-01', replayed: false, costCents: '0.0105', costUsd: '0.00001050' });

      streamId = await pushEvent(buildUsageEvent());
    });

    it('row.costMicros > 0n after the consumer processes the entry', async () => {
      // Extract the ms portion of the Redis stream id as the expected seq
      const seq = streamId.split('-')[0];

      const row = await pollUntil(
        () => getVertexRow(),
        (r) => r !== null && r.costMicros !== null && BigInt(String(r.costMicros)) > 0n,
      );

      expect(row).not.toBeNull();
      expect(BigInt(String(row!.costMicros))).toBe(EXPECTED_COST_MICROS);
    });

    it('row.usageEventId is set to the token-svc response id', async () => {
      const row = await pollUntil(
        () => getVertexRow(),
        (r) => r !== null && r.usageEventId !== null,
      );
      expect(row!.usageEventId).toBe('evt-happy-01');
    });

    it('run.totalCostMicros equals row.costMicros', async () => {
      const run = await pollUntil(
        () => getFlowRun(),
        (r) => r !== null && BigInt(String(r.totalCostMicros ?? 0)) >= EXPECTED_COST_MICROS,
      );
      expect(BigInt(String(run!.totalCostMicros ?? 0))).toBe(EXPECTED_COST_MICROS);
    });

    it('appliedEventSeqs contains the eventSeq from the stream id', async () => {
      const seq = streamId.split('-')[0];
      const row = await getVertexRow();
      expect(row).not.toBeNull();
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
            nodes: [{ id: 'v-idempotent', type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID } }],
            edges: [],
            viewport: { x: 0, y: 0, zoom: 1 },
          } as FlowRun['flowSnapshot'],
        }),
      );
      replayRunId = run.flowRunId;

      // Nock two calls: both succeed so the second delivery also hits token-svc
      // but the SQL-level dedup guard prevents double-counting.
      tokenSvcAdminNock()
        .post(TOKEN_SVC_USAGE_PATH)
        .twice()
        .reply(201, { id: 'evt-idempotent-01', replayed: false, costCents: '0.0105', costUsd: '0.00001050' });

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

      // Push first delivery; wait for it to be processed
      firstStreamId = await pushEvent(payload);
      await pollUntil(
        () => ds.getRepository(FlowRunVertexResult).findOne({ where: { flowRunId: replayRunId, vertexId: 'v-idempotent', organizationId: orgId } }),
        (r) => r !== null && r.usageEventId !== null,
      );

      // Simulate a replay: to test TRUE idempotency (same seq), we call
      // upsertWithCost with the SAME eventSeq directly via the service.
      // The consumer path uses stream-id ms as seq; the re-deliver scenario
      // is covered by the reaper sweep or by out-of-order entries with the
      // same eventSeq.
      const { FlowRunVertexResultService } = await import('../src/flowRunVertexResults/services/flowRunVertexResult.service');
      const svc = app.get(FlowRunVertexResultService);

      const seq = firstStreamId.split('-')[0];
      // Call upsertWithCost with the SAME eventSeq again (simulate second delivery)
      await svc.upsertWithCost({
        organizationId: orgId,
        flowRunId: replayRunId,
        vertexId: 'v-idempotent',
        componentId: COMPONENT_ID,
        vendor: null,
        status: 'BUILT' as import('@kineticflux/shared-dto').VertexResultStatusENUM,
        startedAt: null,
        finishedAt: new Date(),
        durationMs: null,
        inputSummary: null,
        outputSummary: null,
        error: null,
        skipReason: null,
        reusedFromRunId: null,
        eventSeq: seq,
        usage: {
          costMicros: EXPECTED_COST_MICROS,
          usageEventId: 'evt-idempotent-01',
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
      const run = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: replayRunId } });
      expect(run).not.toBeNull();
      // totalCostMicros must equal exactly one application of EXPECTED_COST_MICROS
      expect(BigInt(String(run!.totalCostMicros ?? 0))).toBe(EXPECTED_COST_MICROS);
    });

    it('appliedEventSeqs remains single-element after replay of the same seq', async () => {
      const row = await ds.getRepository(FlowRunVertexResult).findOne({
        where: { flowRunId: replayRunId, vertexId: 'v-idempotent', organizationId: orgId },
      });
      expect(row).not.toBeNull();
      const seqs = (row!.appliedEventSeqs as unknown as string[]) ?? [];
      expect(seqs).toHaveLength(1);
    });
  });

  // ─── Test 3: Loop accumulation ─────────────────────────────────────────────

  describe('Loop accumulation: two vertex-built events with same vertexId, different seqs', () => {
    let loopRunId: string;
    let seq1: string;
    let seq2: string;

    beforeAll(async () => {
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
            nodes: [{ id: 'v-loop', type: 'component', position: { x: 0, y: 0 }, data: { componentId: COMPONENT_ID } }],
            edges: [],
            viewport: { x: 0, y: 0, zoom: 1 },
          } as FlowRun['flowSnapshot'],
        }),
      );
      loopRunId = run.flowRunId;

      // Nock two calls for two distinct token-svc events
      tokenSvcAdminNock()
        .post(TOKEN_SVC_USAGE_PATH)
        .reply(201, { id: 'evt-loop-01', replayed: false, costCents: '0.0105', costUsd: '0.00001050' });
      tokenSvcAdminNock()
        .post(TOKEN_SVC_USAGE_PATH)
        .reply(201, { id: 'evt-loop-02', replayed: false, costCents: '0.0105', costUsd: '0.00001050' });

      const payload = (ts: string) =>
        JSON.stringify({
          type: 'vertex-built',
          runId: loopRunId,
          vertexId: 'v-loop',
          ts,
          usage: { model: MODEL, provider: PROVIDER, inputTokens: INPUT_TOKENS, outputTokens: OUTPUT_TOKENS, cacheCreationTokens: 0, cacheReadTokens: 0 },
        });

      const id1 = await redis.xadd(RUN_EVENTS_STREAM_KEY, '*', 'event', payload(new Date().toISOString()));
      if (!id1) throw new Error('xadd 1 returned null');
      seq1 = id1.split('-')[0];

      // Small delay to guarantee a different ms-based stream id
      await new Promise((r) => setTimeout(r, 10));

      const id2 = await redis.xadd(RUN_EVENTS_STREAM_KEY, '*', 'event', payload(new Date().toISOString()));
      if (!id2) throw new Error('xadd 2 returned null');
      seq2 = id2.split('-')[0];

      // Wait until both seqs land in appliedEventSeqs
      await pollUntil(
        () => ds.getRepository(FlowRunVertexResult).findOne({ where: { flowRunId: loopRunId, vertexId: 'v-loop', organizationId: orgId } }),
        (r) => {
          if (!r) return false;
          const seqs = (r.appliedEventSeqs as unknown as string[]) ?? [];
          return seqs.length >= 2;
        },
        60,
        100,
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
      const seqs = (row!.appliedEventSeqs as unknown as string[]) ?? [];
      const seqStrings = seqs.map((s) => String(s));
      expect(seqStrings).toContain(String(seq1));
      expect(seqStrings).toContain(String(seq2));
      expect(seqStrings).toHaveLength(2);
    });
  });
});
