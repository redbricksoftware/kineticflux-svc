/**
 * Unit tests for FlowRunVertexResultService.upsertWithCost event emission.
 *
 * Uses a real Postgres testcontainer (same schema as upsertWithCost.spec.ts)
 * so the transaction actually commits and we can assert on post-commit
 * emission.
 *
 * KFEventEmitterV2 is provided as a jest mock so event calls are captured
 * without the NestJS event-emitter infrastructure.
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
import { installMissingOrgFilterGuard } from '../../assist/guards/missing-org-filter.guard.js';

// ---------------------------------------------------------------------------
// Minimal schema DDL (mirrors upsertWithCost.spec.ts)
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
    "flowRunVertexResultId" uuid DEFAULT uuid_generate_v4() PRIMARY KEY,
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
  -- svc-18-F3: plain btree only — no unique constraint (matches production partitioned table).
  CREATE INDEX "ix_flow_run_vertex_result_run_vertex_iter"
    ON "flow_run_vertex_results" ("flowRunId", "vertexId", "iterationIndex");
  CREATE INDEX "ix_flow_run_vertex_result_run_vertex_path"
    ON "flow_run_vertex_results" ("flowRunId", "vertexId", "loopIterationPath");
`;

// ---------------------------------------------------------------------------
// Container / DataSource lifecycle
// ---------------------------------------------------------------------------
let container: StartedTestContainer;
let ds: DataSource;
let svc: FlowRunVertexResultService;
type EmitMock = jest.Mock<boolean, [string, unknown]>;
let mockEvents: { emit: EmitMock };

/** Narrowing accessor for emit() payloads captured by the mock. */
function emitPayload(emit: EmitMock, eventName: string): Record<string, unknown> | undefined {
  const call = emit.mock.calls.find(([name]) => name === eventName);
  if (!call) return undefined;
  const payload = call[1];
  return typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : undefined;
}

let organizationId: string;
let flowRunId: string;
const now = new Date('2026-05-21T00:00:00.000Z');

beforeAll(async () => {
  container = await new GenericContainer('postgres:16-alpine')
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

  // Install the dev-only org-filter guard so this spec catches the
  // missing-orgId-predicate anti-pattern at the same place production
  // dev catches it. Without this the spec would let through a regression
  // like the one fixed in 1d8d7ec (rollup UPDATE without organizationId).
  installMissingOrgFilterGuard(ds);

  mockEvents = { emit: jest.fn<boolean, [string, unknown]>() };

  const stubRepo = { createQueryBuilder: jest.fn(), findOne: jest.fn(), query: jest.fn() } as unknown as Repository<never>;

  svc = new FlowRunVertexResultService(stubRepo, stubRepo, stubRepo, stubRepo, ds, mockEvents as unknown as KFEventEmitterV2);
}, 120_000);

afterAll(async () => {
  if (ds?.isInitialized) await ds.destroy();
  await container?.stop();
});

beforeEach(async () => {
  organizationId = uuidv4();
  flowRunId = uuidv4();
  await ds.query(`INSERT INTO "flow_runs" ("flowRunId", "organizationId") VALUES ($1, $2)`, [flowRunId, organizationId]);
  jest.clearAllMocks();
});

afterEach(async () => {
  // Org-filter guard requires organizationId predicate on tenant-scoped tables.
  await ds.query(`DELETE FROM "flow_run_vertex_results" WHERE "flowRunId" = $1 AND "organizationId" = $2`, [flowRunId, organizationId]);
  await ds.query(`DELETE FROM "flow_runs" WHERE "flowRunId" = $1 AND "organizationId" = $2`, [flowRunId, organizationId]);
});

// ---------------------------------------------------------------------------
// Helpers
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

function makeUsage(costMicros: bigint, usageEventId: string | null = null): UsageResultInput {
  return {
    costMicros,
    usageEventId: usageEventId ?? uuidv4(),
    inputTokens: 100,
    outputTokens: 200,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    modelSlug: 'claude-sonnet-4-6',
    providerSlug: 'anthropic',
    providerSource: 'BYO',
    tierKey: null,
    tierVersion: null,
    usageOccurredAt: now,
    recordCount: 1,
    unpricedCallCount: 0,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('upsertWithCost event emission', () => {
  it('emits run.vertex.usage_recorded when usage is present', async () => {
    const vertexId = uuidv4();
    const usageEventId = uuidv4();
    const usage = makeUsage(1000n, usageEventId);

    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });

    const payload = emitPayload(mockEvents.emit, 'run.vertex.usage_recorded');
    expect(payload).toBeDefined();
    expect(typeof payload?.organizationId).toBe('string');
    expect(typeof payload?.flowRunId).toBe('string');
    expect(typeof payload?.vertexId).toBe('string');
    expect(payload?.costMicros).toBe('1000');
    expect(payload?.usageEventId).toBe(usageEventId);
  });

  it('emits run.cost_rolled_up when costDelta > 0', async () => {
    const vertexId = uuidv4();
    const usage = makeUsage(2500n);

    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });

    const payload = emitPayload(mockEvents.emit, 'run.cost_rolled_up');
    expect(payload).toBeDefined();
    expect(payload?.organizationId).toBe(organizationId);
    expect(payload?.flowRunId).toBe(flowRunId);
    expect(payload?.deltaMicros).toBe('2500');
    expect(typeof payload?.newTotalMicros).toBe('string');
    // newTotalMicros must be the post-update value
    expect(BigInt(String(payload?.newTotalMicros))).toBe(2500n);
  });

  it('does NOT emit run.cost_rolled_up on same-seq replay (costDelta = 0)', async () => {
    const vertexId = uuidv4();
    const usage = makeUsage(1000n);

    // First call — applies the seq and rolls up cost
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });
    jest.clearAllMocks();

    // Second call with same seq — should be a no-op for cost rollup
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });

    const costRolledUpCalls = mockEvents.emit.mock.calls.filter(([name]) => name === 'run.cost_rolled_up');
    expect(costRolledUpCalls).toHaveLength(0);
  });

  it('does NOT emit run.vertex.usage_recorded when input.usage is undefined', async () => {
    const vertexId = uuidv4();

    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: undefined });

    const usageCalls = mockEvents.emit.mock.calls.filter(([name]) => name === 'run.vertex.usage_recorded');
    expect(usageCalls).toHaveLength(0);
  });

  it('emits run.vertex.usage_recorded on same-seq replay (usage present, but cost not re-rolled)', async () => {
    // Even when costDelta=0 (replay), usageRecorded should fire because usage is present.
    // This preserves observability of the usage payload even for replays.
    const vertexId = uuidv4();
    const usageEventId = uuidv4();
    const usage = makeUsage(1000n, usageEventId);

    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });
    jest.clearAllMocks();

    // Replay: same seq, same usage — usageRecorded fires, costRolledUp does not
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });

    const usageCalls = mockEvents.emit.mock.calls.filter(([name]) => name === 'run.vertex.usage_recorded');
    expect(usageCalls).toHaveLength(1);
    const costRolledUpCalls = mockEvents.emit.mock.calls.filter(([name]) => name === 'run.cost_rolled_up');
    expect(costRolledUpCalls).toHaveLength(0);
  });

  it('does NOT emit any events when the transaction throws (post-commit guard)', async () => {
    // Regression test: emits must not fire for data that never committed.
    // We inject a broken DataSource whose transaction callback throws after the
    // pre-flight SELECT but before commit. The emit calls are hoisted outside the
    // transaction callback, so if the transaction throws the awaited call propagates
    // the error and the post-commit emit block is never reached.
    const vertexId = uuidv4();
    const usage = makeUsage(1000n);

    // Build a minimal DataSource stub whose transaction() throws synchronously
    // inside the callback to simulate a mid-transaction DB failure.
    const throwingDs = {
      transaction: async (cb: (mgr: unknown) => Promise<void>) => {
        // Simulate partial execution: invoke the callback with a mgr that throws
        // on the second query (the upsert INSERT) to trigger a rollback.
        let callCount = 0;
        const failingMgr = {
          query: (): Promise<unknown[]> => {
            callCount += 1;
            if (callCount >= 2) {
              return Promise.reject(new Error('simulated DB failure mid-transaction'));
            }
            // First call (FOR UPDATE pre-flight) returns empty (no row yet)
            return Promise.resolve([]);
          },
        };
        await cb(failingMgr);
      },
    } as unknown as import('typeorm').DataSource;

    const stubRepo = { createQueryBuilder: jest.fn(), findOne: jest.fn(), query: jest.fn() } as unknown as import('typeorm').Repository<never>;
    const localMockEvents: jest.Mocked<Pick<KFEventEmitterV2, 'emit'>> = { emit: jest.fn() };

    const svcWithThrowingDs = new FlowRunVertexResultService(stubRepo, stubRepo, stubRepo, stubRepo, throwingDs, localMockEvents as unknown as KFEventEmitterV2);

    await expect(svcWithThrowingDs.upsertWithCost({ ...baseInput(vertexId, '200'), usage })).rejects.toThrow('simulated DB failure mid-transaction');

    expect(localMockEvents.emit).not.toHaveBeenCalled();
  });
});
