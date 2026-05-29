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
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { DataSource, Repository } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { VertexResultStatusENUM } from '@kineticflux/shared-dto';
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
    "totalCostMicros" bigint NOT NULL DEFAULT 0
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
    "durationMs"            integer,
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
    "usageOccurredAt"       timestamptz,
    "loopVertexId"          text,
    "iterationIndex"        integer,
    "iterationTotal"        integer,
    "appliedEventSeqs"      BIGINT[] NOT NULL DEFAULT '{}'::bigint[],
    "createdAt"             timestamptz NOT NULL DEFAULT NOW(),
    "updatedAt"             timestamptz NOT NULL DEFAULT NOW()
  );
  CREATE UNIQUE INDEX "uq_flow_run_vertex_result_run_vertex_iter"
    ON "flow_run_vertex_results" ("flowRunId", "vertexId", "iterationIndex") NULLS NOT DISTINCT;
`;

// ---------------------------------------------------------------------------
// Container / DataSource lifecycle
// ---------------------------------------------------------------------------
let container: StartedTestContainer;
let ds: DataSource;
let svc: FlowRunVertexResultService;
let mockEvents: jest.Mocked<Pick<KFEventEmitterV2, 'emit'>>;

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
    .withStartupTimeout(60_000)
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

  mockEvents = { emit: jest.fn() } as jest.Mocked<Pick<KFEventEmitterV2, 'emit'>>;

  const stubRepo = { createQueryBuilder: jest.fn(), findOne: jest.fn(), query: jest.fn() } as unknown as Repository<never>;

  svc = new FlowRunVertexResultService(stubRepo, stubRepo, stubRepo, stubRepo, ds, mockEvents);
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
    iterationTotal: null,
    componentId: 'anthropic.agent',
    vendor: 'anthropic',
    status: VertexResultStatusENUM.BUILT,
    startedAt: now,
    finishedAt: now,
    durationMs: 10,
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
    usageOccurredAt: now,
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

    expect(mockEvents.emit).toHaveBeenCalledWith(
      'run.vertex.usage_recorded',
      expect.objectContaining({
        organizationId: expect.any(String),
        flowRunId: expect.any(String),
        vertexId: expect.any(String),
        costMicros: '1000',
        usageEventId,
      }),
    );
  });

  it('emits run.cost_rolled_up when costDelta > 0', async () => {
    const vertexId = uuidv4();
    const usage = makeUsage(2500n);

    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });

    expect(mockEvents.emit).toHaveBeenCalledWith(
      'run.cost_rolled_up',
      expect.objectContaining({
        organizationId,
        flowRunId,
        deltaMicros: '2500',
        newTotalMicros: expect.any(String),
      }),
    );
    // newTotalMicros must be the post-update value
    const call = (mockEvents.emit as jest.Mock).mock.calls.find(([name]) => name === 'run.cost_rolled_up');
    expect(BigInt(call![1].newTotalMicros)).toBe(2500n);
  });

  it('does NOT emit run.cost_rolled_up on same-seq replay (costDelta = 0)', async () => {
    const vertexId = uuidv4();
    const usage = makeUsage(1000n);

    // First call — applies the seq and rolls up cost
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });
    jest.clearAllMocks();

    // Second call with same seq — should be a no-op for cost rollup
    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage });

    const costRolledUpCalls = (mockEvents.emit as jest.Mock).mock.calls.filter(([name]) => name === 'run.cost_rolled_up');
    expect(costRolledUpCalls).toHaveLength(0);
  });

  it('does NOT emit run.vertex.usage_recorded when input.usage is undefined', async () => {
    const vertexId = uuidv4();

    await svc.upsertWithCost({ ...baseInput(vertexId, '100'), usage: undefined });

    const usageCalls = (mockEvents.emit as jest.Mock).mock.calls.filter(([name]) => name === 'run.vertex.usage_recorded');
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

    const usageCalls = (mockEvents.emit as jest.Mock).mock.calls.filter(([name]) => name === 'run.vertex.usage_recorded');
    expect(usageCalls).toHaveLength(1);
    const costRolledUpCalls = (mockEvents.emit as jest.Mock).mock.calls.filter(([name]) => name === 'run.cost_rolled_up');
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
          query: async () => {
            callCount += 1;
            if (callCount >= 2) {
              throw new Error('simulated DB failure mid-transaction');
            }
            // First call (FOR UPDATE pre-flight) returns empty (no row yet)
            return [];
          },
        };
        await cb(failingMgr);
      },
    } as unknown as import('typeorm').DataSource;

    const stubRepo = { createQueryBuilder: jest.fn(), findOne: jest.fn(), query: jest.fn() } as unknown as import('typeorm').Repository<never>;
    const localMockEvents: jest.Mocked<Pick<KFEventEmitterV2, 'emit'>> = { emit: jest.fn() };

    const svcWithThrowingDs = new FlowRunVertexResultService(stubRepo, stubRepo, stubRepo, stubRepo, throwingDs, localMockEvents);

    await expect(svcWithThrowingDs.upsertWithCost({ ...baseInput(vertexId, '200'), usage })).rejects.toThrow('simulated DB failure mid-transaction');

    expect(localMockEvents.emit).not.toHaveBeenCalled();
  });
});
