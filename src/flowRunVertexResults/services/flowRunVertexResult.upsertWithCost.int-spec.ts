/**
 * Integration tests for FlowRunVertexResultService.upsertWithCost using a
 * real Postgres testcontainer so the SQL semantics (appliedEventSeqs dedup,
 * totalCostMicros rollup) are verified end-to-end.
 *
 * We create the minimal schema manually via raw SQL rather than TypeORM
 * synchronize, which avoids pulling in the full FlowRun entity relation
 * graph (Organization, Flow, User, Trigger …) for a focused unit of work.
 */
import { randomUUID } from 'node:crypto';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { DataSource, Repository } from 'typeorm';
import { VertexResultStatusENUM } from '@kineticflux/shared-dto';

// Test fixtures only need random v4 UUIDs; node:crypto.randomUUID is fully typed
// and avoids importing uuid@14 directly (its exports map has no `types` condition,
// which makes a bare `import from 'uuid'` resolve to `error` under nodenext —
// breaking both tsc and typed-lint). shared-dto's own uuidv7 is unaffected.
const uuidv4 = (): string => randomUUID();
import { FlowRunVertexResultService, VertexResultUpsertInput, UsageResultInput } from './flowRunVertexResult.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

// ---------------------------------------------------------------------------
// Minimal schema DDL (only what the two tested tables need)
// ---------------------------------------------------------------------------
const CREATE_SCHEMA_SQL = `
  CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

  DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'flow_run_vertex_result_status_enum') THEN
      CREATE TYPE flow_run_vertex_result_status_enum AS ENUM (
        'BUILDING','BUILT','FAILED','FAILED_HANDLED','CANCELLED','SKIPPED','CACHED'
      );
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'flow_run_status_enum') THEN
      CREATE TYPE flow_run_status_enum AS ENUM (
        'QUEUED','RUNNING','SUCCEEDED','FAILED','TIMED_OUT','CANCELLED'
      );
    END IF;
  END $$;

  CREATE TABLE IF NOT EXISTS "flow_runs" (
    "flowRunId"       uuid DEFAULT uuid_generate_v4() PRIMARY KEY,
    "organizationId"  uuid NOT NULL,
    "totalCostMicros" bigint NOT NULL DEFAULT 0,
    "unpricedCallCount" integer NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS "flow_run_vertex_results" (
    -- PK default MIRRORS production (@PrimaryUuidV7Column → DEFAULT uuidv7()).
    -- uuidv7() is a Postgres 18 core built-in (RFC 9562); the container below is
    -- pinned to 18 so this resolves natively. This default is LOAD-BEARING for
    -- the upsertWithCost INSERT since 2026-08-07-flowrunverte-1-1 removed the
    -- explicit gen_random_uuid() — the id now comes from THIS default.
    "flowRunVertexResultId" uuid DEFAULT uuidv7() PRIMARY KEY,
    "organizationId"        uuid NOT NULL,
    "flowRunId"             uuid NOT NULL REFERENCES "flow_runs"("flowRunId") ON DELETE CASCADE,
    "vertexId"              text NOT NULL,
    "componentId"           text NOT NULL DEFAULT '',
    "vendor"                text,
    "status"                flow_run_vertex_result_status_enum NOT NULL DEFAULT 'BUILDING',
    "startedAt"             timestamptz,
    "finishedAt"            timestamptz,
    "durationMs"            bigint GENERATED ALWAYS AS ((EXTRACT(EPOCH FROM ("finishedAt" - "startedAt")) * 1000)::bigint) STORED,
    "inputSummary"          jsonb,
    "outputSummary"         jsonb,
    "error"                 jsonb,
    "skipReason"            text,
    "reusedFromRunId"       uuid,
    "eventSeq"              bigint NOT NULL DEFAULT 0,
    "inputTokens"           bigint NOT NULL DEFAULT 0,
    "outputTokens"          bigint NOT NULL DEFAULT 0,
    "cacheCreationTokens"   bigint NOT NULL DEFAULT 0,
    "cacheReadTokens"       bigint NOT NULL DEFAULT 0,
    "costMicros"            bigint NOT NULL DEFAULT 0,
    "usageEventId"          uuid,
    "modelSlug"             text,
    "providerSlug"          text,
    "providerSource"        text,
    "tierKey"               text,
    "tierVersion"           text,
    "usageOccurredAt"       timestamptz,
    "loopVertexId"          text,
    "iterationIndex"        integer,
    "loopIterationPath"     text,
    "iterationTotal"        integer,
    "appliedEventSeqs"      BIGINT[] NOT NULL DEFAULT '{}'::bigint[],
    -- ROULETTE-2B-FU(e): explicit per-record replayability signal for the retry cron.
    "recordCount"           integer NOT NULL DEFAULT 0,
    "unpricedCallCount"     integer NOT NULL DEFAULT 0,
    "componentVersion"      integer,
    "createdAt"             timestamptz NOT NULL DEFAULT NOW(),
    "updatedAt"             timestamptz NOT NULL DEFAULT NOW()
  );
  -- svc-18-F3: Do NOT create a UNIQUE index here.  Production has only a plain
  -- btree on this triple (no unique constraint) because the table is partitioned
  -- and a unique constraint would need the partition key.  A test-only unique
  -- index would make the FOR-UPDATE double-count regression test pass for the
  -- wrong reason (unique constraint blocks concurrent INSERTs even without the
  -- FOR-UPDATE, so it does not exercise the actual production locking semantics).
  CREATE INDEX "ix_flow_run_vertex_result_run_vertex_iter"
    ON "flow_run_vertex_results" ("flowRunId", "vertexId", "iterationIndex");
  CREATE INDEX "ix_flow_run_vertex_result_run_vertex_path"
    ON "flow_run_vertex_results" ("flowRunId", "vertexId", "loopIterationPath");
`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
interface VertexRow {
  appliedEventSeqs: string[];
  costMicros: string;
  inputTokens: string;
  usageEventId: string | null;
  componentVersion: number | null;
  durationMs: number | null;
  modelSlug?: string | null;
  providerSlug?: string | null;
  providerSource?: string | null;
  recordCount?: number;
  unpricedCallCount?: number;
}

interface RunRow {
  totalCostMicros: string;
  unpricedCallCount: number;
}

async function readVertexRow(ds: DataSource, flowRunId: string, vertexId: string): Promise<VertexRow | null> {
  const rows: VertexRow[] = await ds.query(
    `SELECT "appliedEventSeqs", "costMicros"::text, "inputTokens"::text, "usageEventId", "componentVersion", "durationMs"::int,
            "modelSlug", "providerSlug", "providerSource", "recordCount", "unpricedCallCount"
     FROM "flow_run_vertex_results" WHERE "flowRunId" = $1 AND "vertexId" = $2`,
    [flowRunId, vertexId],
  );
  return rows[0] ?? null;
}

async function readFlowRun(ds: DataSource, flowRunId: string): Promise<RunRow | null> {
  const rows: RunRow[] = await ds.query(`SELECT "totalCostMicros"::text, "unpricedCallCount" FROM "flow_runs" WHERE "flowRunId" = $1`, [flowRunId]);
  return rows[0] ?? null;
}

async function readVertexPk(ds: DataSource, flowRunId: string, vertexId: string): Promise<string | null> {
  const rows: Array<{ flowRunVertexResultId: string }> = await ds.query(`SELECT "flowRunVertexResultId" FROM "flow_run_vertex_results" WHERE "flowRunId" = $1 AND "vertexId" = $2`, [flowRunId, vertexId]);
  return rows[0]?.flowRunVertexResultId ?? null;
}

// The version nibble of a canonical UUID string (8-4-4-4-12) is the first hex
// digit of the 3rd group, i.e. index 14: "018f1a2b-3c4d-7e5f-...". v7 → '7',
// v4 → '4'. Kept dependency-free so the assertion reads plainly.
function uuidVersionNibble(uuid: string): string {
  return uuid.charAt(14);
}

// ---------------------------------------------------------------------------
// Container / DataSource lifecycle (shared across all tests in this file)
// ---------------------------------------------------------------------------
let container: StartedTestContainer;
let ds: DataSource;
let svc: FlowRunVertexResultService;

let organizationId: string;
let flowRunId: string;
const now = new Date('2026-05-21T00:00:00.000Z');

beforeAll(async () => {
  // Start a throwaway Postgres 18 container. Pinned to 18 (not 16) because the
  // PK column's production default is uuidv7(), a Postgres 18 core built-in that
  // the upsertWithCost INSERT now relies on (2026-08-07-flowrunverte-1-1).
  container = await new GenericContainer('postgres:18-alpine')
    .withExposedPorts(5432)
    .withEnvironment({
      POSTGRES_DB: 'kf_test',
      POSTGRES_USER: 'postgres',
      POSTGRES_PASSWORD: 'password',
    })
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(60_000))
    .start();

  const host = container.getHost();
  const port = container.getMappedPort(5432);

  // Use a minimal entity-less DataSource — all queries are raw SQL so TypeORM
  // doesn't need to resolve entity relations. This avoids pulling in the full
  // FlowRun/FlowRunVertexResult relation graph (Organization, Flow, User, …).
  ds = new DataSource({
    type: 'postgres',
    host,
    port,
    username: 'postgres',
    password: 'password',
    database: 'kf_test',
    entities: [],
    logging: false,
  });
  await ds.initialize();
  await ds.query(CREATE_SCHEMA_SQL);

  // The repos are not exercised by upsertWithCost (it uses dataSource.transaction
  // with raw SQL inside). Pass minimal stubs so the constructor is satisfied.
  const stubRepo = { createQueryBuilder: jest.fn(), findOne: jest.fn(), query: jest.fn() } as unknown as Repository<never>;
  const mockEvents = { emit: jest.fn() } as unknown as KFEventEmitterV2;

  svc = new FlowRunVertexResultService(stubRepo, stubRepo, stubRepo, stubRepo, ds, mockEvents);
}, 120_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

// Insert a minimal flow_run row before each test so the FK constraint is satisfied.
beforeEach(async () => {
  organizationId = uuidv4();
  flowRunId = uuidv4();
  await ds.query(`INSERT INTO "flow_runs" ("flowRunId", "organizationId") VALUES ($1, $2)`, [flowRunId, organizationId]);
});

afterEach(async () => {
  await ds.query(`DELETE FROM "flow_run_vertex_results" WHERE "flowRunId" = $1`, [flowRunId]);
  await ds.query(`DELETE FROM "flow_runs" WHERE "flowRunId" = $1`, [flowRunId]);
});

// ---------------------------------------------------------------------------
// Helpers to build input structs
// ---------------------------------------------------------------------------
function baseInput(vertexId: string, eventSeq: string): VertexResultUpsertInput {
  return {
    organizationId,
    flowRunId,
    vertexId,
    loopVertexId: null,
    iterationIndex: null,
    loopIterationPath: null,
    iterationTotal: null,
    componentId: 'anthropic.agent',
    componentVersion: null,
    vendor: 'anthropic',
    status: VertexResultStatusENUM.BUILT,
    startedAt: now,
    finishedAt: now,
    inputSummary: null,
    outputSummary: null,
    error: null,
    skipReason: null,
    reusedFromRunId: null,
    eventSeq,
  };
}

function makeUsage(
  costMicros: bigint,
  usageEventId: string | null = null,
  providerSource: string | null = 'BYO',
  // Served-tier identity (ROULETTE-2B 8c) — null for BYO/non-tier fixtures;
  // callers pass 'FOCUS'/'1.0' alongside a 'KF_TIER' providerSource.
  tierKey: string | null = null,
  tierVersion: string | null = null,
  // How many billable calls this event folded together (ROULETTE-2B-FU(e)).
  recordCount = 1,
): UsageResultInput {
  return {
    costMicros,
    usageEventId,
    inputTokens: 100,
    outputTokens: 200,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    modelSlug: 'claude-sonnet-4-6',
    providerSlug: 'anthropic',
    providerSource,
    tierKey,
    tierVersion,
    usageOccurredAt: now,
    recordCount,
    unpricedCallCount: 0,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('FlowRunVertexResultService.upsertWithCost', () => {
  it('first write inserts row with appliedEventSeqs=[seq] and FlowRun cost delta = costMicros', async () => {
    const vertexId = 'v1';
    const usageEventId = uuidv4();
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), componentVersion: 7, usage: makeUsage(5000n, usageEventId) });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row).not.toBeNull();
    expect(row!.appliedEventSeqs).toEqual(['100']);
    expect(BigInt(row!.costMicros)).toBe(5000n);
    expect(BigInt(row!.inputTokens)).toBe(100n);
    expect(row!.usageEventId).toBe(usageEventId);
    expect(row!.componentVersion).toBe(7);

    const run = await readFlowRun(ds, flowRunId);
    expect(BigInt(run!.totalCostMicros)).toBe(5000n);
  });

  // SEC-B-01 (security review, Flux B Task 21): providerSource round-trips
  // through the real raw-SQL upsert (INSERT column list + UPDATE COALESCE),
  // proving the manually-renumbered positional SQL params ($29 new column,
  // $30 shifted WHERE-clause PK) are wired correctly end-to-end.
  it('SEC-B-01: INSERT persists providerSource alongside modelSlug/providerSlug', async () => {
    const vertexId = 'v-kf-insert';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(5000n, null, 'KF_TIER', 'FOCUS', '1.0') });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row!.providerSource).toBe('KF_TIER');
    expect(row!.modelSlug).toBe('claude-sonnet-4-6');
    expect(row!.providerSlug).toBe('anthropic');
  });

  it('SEC-B-01: UPDATE COALESCEs providerSource the same way as modelSlug/providerSlug — a later non-null value overwrites', async () => {
    const vertexId = 'v-kf-overwrite';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(1000n, null, 'KF_TIER', 'FOCUS', '1.0') });
    expect((await readVertexRow(ds, flowRunId, vertexId))!.providerSource).toBe('KF_TIER');

    // A second, later event for the SAME vertex (different eventSeq) with a
    // different providerSource overwrites — matching modelSlug/providerSlug's
    // existing COALESCE($N, "col") semantics exactly (last non-null wins).
    await svc.upsertWithCost({ ...baseInput(vertexId, '200'), usage: makeUsage(2000n, null, 'BYO') });
    expect((await readVertexRow(ds, flowRunId, vertexId))!.providerSource).toBe('BYO');
  });

  it('SEC-B-01: an update with no usage (usage=undefined) leaves a previously-persisted providerSource unchanged', async () => {
    const vertexId = 'v-kf-preserve';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(1000n, null, 'KF_TIER', 'FOCUS', '1.0') });
    expect((await readVertexRow(ds, flowRunId, vertexId))!.providerSource).toBe('KF_TIER');

    // A later lifecycle event for the same vertex with NO usage payload
    // (e.g. a status-only update) must not clobber the already-persisted
    // providerSource — COALESCE(null, "providerSource") preserves it.
    await svc.upsertWithCost({ ...baseInput(vertexId, '200'), status: VertexResultStatusENUM.BUILT });
    expect((await readVertexRow(ds, flowRunId, vertexId))!.providerSource).toBe('KF_TIER');
  });

  // ROULETTE-2B-FU(e): recordCount is what the billing-retry cron reads to decide
  // whether a row can be replayed as per-record token-svc submissions, so it has to
  // stay in exact lockstep with appliedEventSeqs through the real raw SQL — including
  // the manually-renumbered params ($32 new column, $33 shifted WHERE-clause PK).
  it('recordCount: INSERT persists the event‘s record count', async () => {
    const vertexId = 'v-rc-insert';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(5000n, null, 'BYO', null, null, 3) });
    expect((await readVertexRow(ds, flowRunId, vertexId))!.recordCount).toBe(3);
  });

  it('recordCount: a second event ACCUMULATES, so a two-seq row of single-record events reads as replayable', async () => {
    const vertexId = 'v-rc-accumulate';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(1000n) });
    await svc.upsertWithCost({ ...baseInput(vertexId, '200'), usage: makeUsage(1000n) });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row!.appliedEventSeqs).toEqual(['100', '200']);
    // Equal counts ⇒ every seq contributed exactly one record ⇒ replayable.
    expect(row!.recordCount).toBe(row!.appliedEventSeqs.length);
  });

  it('recordCount: a multi-record event on ONE seq leaves the counts unequal ⇒ the row reads as an aggregate', async () => {
    const vertexId = 'v-rc-aggregate';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(1000n, null, null, null, null, 2) });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row!.appliedEventSeqs).toEqual(['100']);
    expect(row!.recordCount).toBe(2);
  });

  it('recordCount: a same-seq replay does NOT double-count (same guard as tokens/appliedEventSeqs)', async () => {
    const vertexId = 'v-rc-replay';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(1000n) });
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(1000n) });
    expect((await readVertexRow(ds, flowRunId, vertexId))!.recordCount).toBe(1);
  });

  it('recordCount: an update with no usage leaves the accumulated count alone', async () => {
    const vertexId = 'v-rc-preserve';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(1000n, null, 'BYO', null, null, 2) });
    await svc.upsertWithCost({ ...baseInput(vertexId, '200'), status: VertexResultStatusENUM.BUILT });
    expect((await readVertexRow(ds, flowRunId, vertexId))!.recordCount).toBe(2);
  });

  it('counts the calls without a price on the vertex and the run, once for each event, also next to a cost (web-928)', async () => {
    const vertexId = 'v-unpriced';
    const usage = (costMicros: bigint, unpricedCallCount: number) => ({ ...makeUsage(costMicros), unpricedCallCount });
    const counts = async () => [(await readVertexRow(ds, flowRunId, vertexId))!.unpricedCallCount, (await readFlowRun(ds, flowRunId))!.unpricedCallCount];
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: usage(0n, 1) });
    expect(await counts()).toEqual([1, 1]);
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: usage(0n, 1) });
    expect(await counts()).toEqual([1, 1]);
    await svc.upsertWithCost({ ...baseInput(vertexId, '300'), usage: usage(500n, 2) });
    await svc.upsertWithCost({ ...baseInput(vertexId, '200'), usage: usage(700n, 0) });
    await svc.upsertWithCost(baseInput(vertexId, '400'));
    expect(await counts()).toEqual([3, 3]);
    expect((await readFlowRun(ds, flowRunId))!.totalCostMicros).toBe('1200');
  });

  it('durationMs is a STORED generated column derived from finishedAt - startedAt (P4)', async () => {
    // INSERT branch: both timestamps present -> computed on insert.
    const v1 = 'v-dur-insert';
    await svc.upsertWithCost({ ...baseInput(v1, '100'), finishedAt: new Date(now.getTime() + 250), usage: makeUsage(0n) });
    expect((await readVertexRow(ds, flowRunId, v1))!.durationMs).toBe(250);

    // UPDATE (COALESCE) branch — the real consumer pattern, two separate events:
    // started-only -> null; finishedAt arrives later -> recomputed.
    const v2 = 'v-dur-update';
    await svc.upsertWithCost({ ...baseInput(v2, '100'), status: VertexResultStatusENUM.BUILDING, finishedAt: null, usage: makeUsage(0n) });
    expect((await readVertexRow(ds, flowRunId, v2))!.durationMs).toBeNull();
    await svc.upsertWithCost({ ...baseInput(v2, '200'), finishedAt: new Date(now.getTime() + 500), usage: makeUsage(0n) });
    expect((await readVertexRow(ds, flowRunId, v2))!.durationMs).toBe(500);
  });

  // ---- SVC-BUG-038: pricing-miss (costMicros = 0) usage is still real spend ----

  it('accumulates tokens and appliedEventSeqs across TWO distinct zero-cost (pricing-miss) events', async () => {
    const vertexId = 'v-zero-cost-multi';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(0n) }); // INSERT branch
    await svc.upsertWithCost({ ...baseInput(vertexId, '200'), usage: makeUsage(0n) }); // UPDATE branch

    const row = await readVertexRow(ds, flowRunId, vertexId);
    // Pre-fix: appliedEventSeqs stayed [] (no idempotency guard at all) and the
    // second event's tokens were dropped entirely, so inputTokens read 100.
    expect(row!.appliedEventSeqs).toEqual(['100', '200']);
    expect(BigInt(row!.inputTokens)).toBe(200n);
    expect(row!.recordCount).toBe(2);
    // ...and no money was invented for a pricing-cache miss.
    expect(BigInt(row!.costMicros)).toBe(0n);
    expect(BigInt((await readFlowRun(ds, flowRunId))!.totalCostMicros)).toBe(0n);
  });

  it('a same-seq zero-cost replay is idempotent (the guard the empty appliedEventSeqs used to defeat)', async () => {
    const vertexId = 'v-zero-cost-replay';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(0n) });
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(0n) });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row!.appliedEventSeqs).toEqual(['100']);
    expect(BigInt(row!.inputTokens)).toBe(100n);
    expect(row!.recordCount).toBe(1);
  });

  it('an event with NO usage writes no tokens and no applied seq', async () => {
    const vertexId = 'v-no-usage';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100') });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row!.appliedEventSeqs).toEqual([]);
    expect(BigInt(row!.inputTokens)).toBe(0n);
    expect(row!.recordCount).toBe(0);
  });

  it('same-seq replay does NOT increment tokens or cost', async () => {
    const vertexId = 'v2';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(5000n) });
    // Second call with identical eventSeq — must be a no-op for cost/tokens.
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(5000n) });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(BigInt(row!.costMicros)).toBe(5000n);
    expect(row!.appliedEventSeqs).toEqual(['100']);

    const run = await readFlowRun(ds, flowRunId);
    expect(BigInt(run!.totalCostMicros)).toBe(5000n); // not 10000n
  });

  it('an event that is in the stream twice counts once, although each entry has a sequence of its own', async () => {
    const vertexId = 'v-twice-in-stream';
    const usage = { ...makeUsage(1000n), billingSeq: '4611686018427387999' };
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });
    const totalBefore = (await readFlowRun(ds, flowRunId))!.totalCostMicros;
    await svc.upsertWithCost({ ...baseInput(vertexId, '200'), usage });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row!.appliedEventSeqs).toEqual(['4611686018427387999']);
    expect(BigInt(row!.costMicros)).toBe(1000n);
    expect(row!.recordCount).toBe(1);
    expect((await readFlowRun(ds, flowRunId))!.totalCostMicros).toBe(totalBefore);
  });

  it('different-seq same vertex (loop iteration 2) ADDs tokens and cost', async () => {
    const vertexId = 'v3';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(5000n) });
    await svc.upsertWithCost({ ...baseInput(vertexId, '200'), usage: makeUsage(3000n) });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row!.appliedEventSeqs.sort()).toEqual(['100', '200']);
    expect(BigInt(row!.costMicros)).toBe(8000n);
    // token counts should also sum (100 + 100 = 200)
    expect(BigInt(row!.inputTokens)).toBe(200n);

    const run = await readFlowRun(ds, flowRunId);
    expect(BigInt(run!.totalCostMicros)).toBe(8000n);
  });

  it('upsert with no usage (usage=undefined) writes row without cost columns', async () => {
    const vertexId = 'v4';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: undefined });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row).not.toBeNull();
    expect(BigInt(row!.costMicros)).toBe(0n);
    expect(row!.appliedEventSeqs).toEqual([]);

    const run = await readFlowRun(ds, flowRunId);
    expect(BigInt(run!.totalCostMicros)).toBe(0n);
  });

  it('same-seq replay from concurrent consumers does NOT double-count totalCostMicros', async () => {
    // Regression test for the FOR UPDATE pre-flight race:
    // Two concurrent calls with the same eventSeq should result in exactly one
    // cost application — not two. Without the FOR UPDATE lock, both concurrent
    // callers could read seqApplied=false simultaneously and both execute the
    // step-3 UPDATE on flow_runs, doubling totalCostMicros.
    const vertexId = 'v5';
    await Promise.all([svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(5000n) }), svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(5000n) })]);

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(BigInt(row!.costMicros)).toBe(5000n);
    expect(row!.appliedEventSeqs).toEqual(['100']);

    const run = await readFlowRun(ds, flowRunId);
    // Must be 5000, NOT 10000. Without FOR UPDATE this was 10000.
    expect(BigInt(run!.totalCostMicros)).toBe(5000n);
  });

  // svc-054-01: an auto-retry of the run writes into the same rows.
  describe('a step that runs again', () => {
    const at = (second: number): Date => new Date(now.getTime() + second * 1000);
    const error = { errorType: 'ComponentError', code: 'HTTP_500', message: 'boom', retryable: true, userMessage: null };
    const event = (eventSeq: string, over: Partial<VertexResultUpsertInput>): Promise<void> => svc.upsertWithCost({ ...baseInput('v7', eventSeq), startedAt: null, finishedAt: null, ...over });
    const row = async (): Promise<Record<string, unknown>> => {
      const rows: Array<Record<string, unknown>> = await ds.query(`SELECT "status", "startedAt", "finishedAt", "durationMs"::int, "outputSummary", "error", "skipReason", "reusedFromRunId" FROM "flow_run_vertex_results" WHERE "flowRunId" = $1`, [
        flowRunId,
      ]);
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    const blank = { outputSummary: null, error: null, skipReason: null, reusedFromRunId: null };

    beforeEach(async () => {
      await event('100', { status: VertexResultStatusENUM.BUILDING, startedAt: at(0) });
      await event('200', { status: VertexResultStatusENUM.FAILED, finishedAt: at(5), error });
      expect(await row()).toMatchObject({ status: 'FAILED', durationMs: 5000, error });
    });

    it('shows nothing of the attempt before', async () => {
      await event('300', { status: VertexResultStatusENUM.BUILDING, startedAt: at(60) });
      expect(await row()).toEqual({ ...blank, status: 'BUILDING', startedAt: at(60), finishedAt: null, durationMs: null });
      await event('400', { status: VertexResultStatusENUM.BUILT, finishedAt: at(62), outputSummary: { keys: ['ok'], size: 2 } });
      expect(await row()).toEqual({ ...blank, status: 'BUILT', startedAt: at(60), finishedAt: at(62), durationMs: 2000, outputSummary: { keys: ['ok'], size: 2 } });
    });

    it('has no start when it is skipped this time', async () => {
      await event('300', { status: VertexResultStatusENUM.SKIPPED, finishedAt: at(60), skipReason: 'upstream-failed' });
      expect(await row()).toEqual({ ...blank, status: 'SKIPPED', startedAt: null, finishedAt: at(60), durationMs: null, skipReason: 'upstream-failed' });
    });

    it('keeps the summary of a step that is reused', async () => {
      await event('300', { status: VertexResultStatusENUM.BUILT, finishedAt: at(6), outputSummary: { keys: ['ok'], size: 2 } });
      await event('400', { status: VertexResultStatusENUM.CACHED, finishedAt: at(60) });
      expect(await row()).toMatchObject({ status: 'CACHED', outputSummary: { keys: ['ok'], size: 2 } });
    });

    it('takes only the usage of an event of the attempt before that comes late', async () => {
      await event('300', { status: VertexResultStatusENUM.BUILDING, startedAt: at(60) });
      await event('250', { status: VertexResultStatusENUM.FAILED, finishedAt: at(9), error, usage: makeUsage(500n) } as Partial<VertexResultUpsertInput>);
      expect(await row()).toEqual({ ...blank, status: 'BUILDING', startedAt: at(60), finishedAt: null, durationMs: null });
      expect((await readVertexRow(ds, flowRunId, 'v7'))?.costMicros).toBe('500');
    });
  });

  it('updates the row even when EXCLUDED.eventSeq is smaller, as long as costMicros > 0 (spec §6.6)', async () => {
    // Seed a row with eventSeq=200 and no usage (costMicros=0, appliedEventSeqs=[]).
    const vertexId = 'v6';
    await svc.upsertWithCost({ ...baseInput(vertexId, '200'), usage: undefined });

    const seedRow = await readVertexRow(ds, flowRunId, vertexId);
    expect(seedRow).not.toBeNull();
    expect(BigInt(seedRow!.costMicros)).toBe(0n);
    expect(seedRow!.appliedEventSeqs).toEqual([]);

    // Now call with eventSeq=100 (smaller than stored 200) but non-zero costMicros.
    // The WHERE clause's OR EXCLUDED."costMicros"::bigint > 0 arm must allow the update.
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(500n) });

    const row = await readVertexRow(ds, flowRunId, vertexId);
    expect(row).not.toBeNull();
    // costMicros and tokens must reflect the usage from seq=100.
    expect(BigInt(row!.costMicros)).toBe(500n);
    expect(BigInt(row!.inputTokens)).toBe(100n);
    // appliedEventSeqs must include seq=100 (the cost-bearing seq).
    expect(row!.appliedEventSeqs).toContain('100');

    const run = await readFlowRun(ds, flowRunId);
    expect(BigInt(run!.totalCostMicros)).toBe(500n);
  });
});

// ---------------------------------------------------------------------------
// PK uuidv7 contract (2026-08-07-flowrunverte-1-1)
//
// flowRunVertexResult.entity.ts documents that this high-insert, RANGE-partitioned
// table's PK MUST use uuidv7() for time-ordered btree locality, and forbids
// diverging to random v4. The raw INSERT previously supplied gen_random_uuid()
// (v4), overriding the entity's DEFAULT uuidv7() and reintroducing exactly that
// fragmentation. These tests assert the generated PK is version-7 and its ids are
// time-ordered — RED before the fix (v4, nibble '4'), GREEN after (default fires).
// ---------------------------------------------------------------------------
describe('FlowRunVertexResultService.upsertWithCost — PK uuidv7 contract', () => {
  it('INSERT-branch: the generated PK is a version-7 UUID (entity DEFAULT uuidv7() fires, not v4)', async () => {
    const vertexId = 'v-pk-v7';
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: makeUsage(1000n) });

    const pk = await readVertexPk(ds, flowRunId, vertexId);
    expect(pk).not.toBeNull();
    // Pre-fix this was '4' (gen_random_uuid → uuidv4), defeating the PK contract.
    expect(uuidVersionNibble(pk!)).toBe('7');
    // Sanity: the RFC-4122/9562 variant nibble (index 19) is 8/9/a/b.
    expect(pk!.charAt(19)).toMatch(/[89ab]/);
  });

  it('INSERT-branch: two rows inserted in sequence get time-ordered (monotonic) PKs', async () => {
    // Two distinct vertices → two INSERT-branch rows on the same run. A ~3ms gap
    // guarantees distinct millisecond timestamps, so uuidv7's leading 48-bit
    // timestamp makes the canonical strings strictly lexicographically ordered.
    // A random-v4 PK would order arbitrarily — this is the locality property the
    // PK contract exists to preserve.
    await svc.upsertWithCost({ ...baseInput('v-pk-order-1', '100'), usage: makeUsage(1000n) });
    await new Promise((resolve) => setTimeout(resolve, 3));
    await svc.upsertWithCost({ ...baseInput('v-pk-order-2', '100'), usage: makeUsage(1000n) });

    const pk1 = await readVertexPk(ds, flowRunId, 'v-pk-order-1');
    const pk2 = await readVertexPk(ds, flowRunId, 'v-pk-order-2');
    expect(pk1).not.toBeNull();
    expect(pk2).not.toBeNull();
    expect(uuidVersionNibble(pk1!)).toBe('7');
    expect(uuidVersionNibble(pk2!)).toBe('7');
    // Later insert → lexicographically greater id (time-ordered append).
    expect(pk2! > pk1!).toBe(true);
  });

  // The payload-write HTTP path (upsertPayload) inserts via TypeORM's
  // mgr.insert(), which skips @BeforeInsert and never sets the PK, so it too must
  // land on the DEFAULT uuidv7(). This path was already correct — the test locks
  // in that BOTH writers honor the contract.
  it('payload-write branch (mgr.insert stub) also gets a version-7 PK', async () => {
    // A raw INSERT that mirrors upsertPayload's mgr.insert stub: PK omitted, so
    // the entity DEFAULT uuidv7() supplies it. (This int-spec constructs the svc
    // without the snapshot cache / read repos upsertPayload needs, so we exercise
    // the same DB-default mechanism directly rather than through that method.)
    const vertexId = 'v-pk-payload-stub';
    await ds.query(
      `INSERT INTO "flow_run_vertex_results" ("organizationId", "flowRunId", "vertexId", "componentId", "status", "eventSeq")
       VALUES ($1, $2, $3, $4, 'BUILDING', 0)`,
      [organizationId, flowRunId, vertexId, '__pending_event_sync__'],
    );
    const pk = await readVertexPk(ds, flowRunId, vertexId);
    expect(pk).not.toBeNull();
    expect(uuidVersionNibble(pk!)).toBe('7');
  });
});
