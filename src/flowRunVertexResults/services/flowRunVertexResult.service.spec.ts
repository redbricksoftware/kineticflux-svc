import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getDataSourceToken, getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, FlowRunVertexResult, RunEvent, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import {
  FlowRunSnapshotCache,
  FlowRunVertexResultService,
  PENDING_EVENT_SYNC_COMPONENT_ID,
  PENDING_EVENT_SYNC_EVENT_SEQ,
  VERTEX_RESULTS_LIST_CAP,
  VERTEX_UPSERT_LOCK_TIMEOUT_MS,
  VERTEX_UPSERT_STATEMENT_TIMEOUT_MS,
  isPendingEventSyncRow,
  mapEventToUpsert,
  resolveLoopIterationPath,
  toDTO,
  vertexRowLockKey,
} from './flowRunVertexResult.service.js';
import type { UsageResultInput } from './flowRunVertexResult.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

interface WhereClauseRecord {
  clause: string;
  params?: Record<string, unknown>;
}

interface QbCalls {
  whereClauses: WhereClauseRecord[];
  setValue?: unknown;
}

interface MockQb {
  calls: QbCalls;
  delete: jest.Mock;
  update: jest.Mock;
  from: jest.Mock;
  comment: jest.Mock;
  set: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  execute: jest.Mock;
}

/**
 * The transaction manager both write paths now run inside (SVC-BUG-032 added
 * one to `upsertPayload` too). `insert`/`update` forward to the writer-repo mock
 * with the repo arity, so the assertions in this file keep reading
 * `writeRepo.insert/update` regardless of which surface issued the write.
 */
function makeDataSourceMock(repo?: ReturnType<typeof makeRepoMock>) {
  return {
    transaction: jest.fn().mockImplementation((cb: (mgr: unknown) => Promise<unknown>) =>
      cb({
        // Pre-flight SELECT FOR UPDATE returns { seqApplied: boolean };
        // default to empty array (row not found → seqAlreadyApplied = false).
        query: repo ? repo.query : jest.fn().mockResolvedValue([]),
        insert: jest.fn((_target: unknown, entity: unknown) => (repo ? repo.insert(entity) : Promise.resolve(undefined))),
        update: jest.fn((_target: unknown, criteria: unknown, partial: unknown) => (repo ? repo.update(criteria, partial) : Promise.resolve(undefined))),
      }),
    ),
  };
}

function makeRepoMock() {
  return {
    // `query`/`insert` call args are read back in assertions below; explicit
    // <Return, Args> keeps those read-backs typed rather than `any`.
    query: jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValue([]),
    find: jest.fn().mockResolvedValue([]),
    findOne: jest.fn().mockResolvedValue(null),
    insert: jest.fn<Promise<unknown>, [unknown]>().mockResolvedValue(undefined),
    update: jest.fn().mockResolvedValue(undefined),
    createQueryBuilder: jest.fn((): MockQb => {
      const calls: QbCalls = { whereClauses: [] };
      const qb: MockQb = {
        calls,
        delete: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        comment: jest.fn().mockReturnThis(),
        set: jest.fn((v: unknown) => {
          calls.setValue = v;
          return qb;
        }),
        where: jest.fn((clause: string, params?: Record<string, unknown>) => {
          calls.whereClauses.push({ clause, params });
          return qb;
        }),
        andWhere: jest.fn((clause: string, params?: Record<string, unknown>) => {
          calls.whereClauses.push({ clause, params });
          return qb;
        }),
        execute: jest.fn().mockResolvedValue({ affected: 1 }),
      };
      return qb;
    }),
  };
}

/**
 * Builds a Repository mock for FlowRunSnapshotCache. Models the chained
 * QueryBuilder shape FlowRunSnapshotCache.loadRun uses (createQueryBuilder →
 * comment → select → where → getOne) — the @cross-org marker requires the
 * QueryBuilder path because TypeORM's findOne can't emit a SQL comment.
 *
 * The resolver is called per-where() with the bound `flowRunId` and decides
 * what `getOne()` will return for that lookup.
 */
// The snapshot row shape the cache's getOne() consumes (a partial FlowRun:
// only flowRunId/organizationId/flowSnapshot are selected by loadRun).
type SnapshotRow = {
  flowRunId: string;
  flowId?: string;
  organizationId: string;
  flowSnapshot: { nodes: Array<{ id: string; data: { componentId?: string; componentVersion?: number } }> };
} | null;
type SnapshotResolver = SnapshotRow | ((flowRunId: string) => SnapshotRow);

function makeSnapshotRunsMock(resolverOrValue: SnapshotResolver): {
  createQueryBuilder: jest.Mock;
  setResolver: (next: SnapshotResolver) => void;
} {
  let resolver = resolverOrValue;
  const where = jest.fn().mockImplementation((_clause: string, params: { flowRunId: string }) => {
    const value = typeof resolver === 'function' ? resolver(params.flowRunId) : resolver;
    qb.getOne.mockResolvedValueOnce(value);
    return qb;
  });
  const qb = {
    comment: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    where,
    getOne: jest.fn(),
  };
  return {
    createQueryBuilder: jest.fn(() => qb),
    setResolver: (next) => {
      resolver = next;
    },
  };
}

describe('mapEventToUpsert', () => {
  const ts = '2026-05-08T12:00:00.000Z';
  const orgId = 'org-uuid';
  const seq = '1714972800123';

  it('returns null for run-started', () => {
    const ev: RunEvent = { type: 'run-started', runId: 'r', ts, category: 'terminal' };
    expect(mapEventToUpsert(ev, 'slack.postMessage', null, orgId, seq)).toBeNull();
  });

  it('returns null for run-finished', () => {
    const ev: RunEvent = { type: 'run-finished', runId: 'r', ts, status: 'SUCCEEDED', category: 'terminal' };
    expect(mapEventToUpsert(ev, 'slack.postMessage', null, orgId, seq)).toBeNull();
  });

  it('maps vertex-started → BUILDING with startedAt', () => {
    const ev: RunEvent = { type: 'vertex-started', runId: 'r', vertexId: 'v1', ts, category: 'terminal' };
    const out = mapEventToUpsert(ev, 'slack.postMessage', null, orgId, seq)!;
    expect(out.status).toBe(VertexResultStatusENUM.BUILDING);
    expect(out.startedAt?.toISOString()).toBe(ts);
    expect(out.finishedAt).toBeNull();
    expect(out.vendor).toBe('slack');
    expect(out.eventSeq).toBe(seq);
  });

  it('maps vertex-built → BUILT with finishedAt + outputSummary', () => {
    const ev: RunEvent = { type: 'vertex-built', runId: 'r', vertexId: 'v1', ts, outputSummary: { keys: ['k1', 'k2'], size: 42 }, category: 'terminal' };
    const out = mapEventToUpsert(ev, 'slack.postMessage', null, orgId, seq)!;
    expect(out.status).toBe(VertexResultStatusENUM.BUILT);
    expect(out.finishedAt?.toISOString()).toBe(ts);
    expect(out.outputSummary).toEqual({ keys: ['k1', 'k2'], size: 42 });
  });

  it('maps vertex-failed → FAILED with error', () => {
    const ev: RunEvent = { type: 'vertex-failed', runId: 'r', vertexId: 'v1', ts, error: { errorType: 'ComponentExecutionError', message: 'oops', code: null, retryable: false, userMessage: null }, category: 'terminal' };
    const out = mapEventToUpsert(ev, 'http.get', null, orgId, seq)!;
    expect(out.status).toBe(VertexResultStatusENUM.FAILED);
    expect(out.error).toMatchObject({ errorType: 'ComponentExecutionError', message: 'oops', retryable: false });
  });

  it('maps vertex-failed-handled → FAILED_HANDLED with error', () => {
    const ev: RunEvent = { type: 'vertex-failed-handled', runId: 'r', vertexId: 'v1', ts, error: { errorType: 'TimeoutError', message: 'slow', code: null, retryable: false, userMessage: null }, category: 'terminal' };
    const out = mapEventToUpsert(ev, 'http.get', null, orgId, seq)!;
    expect(out.status).toBe(VertexResultStatusENUM.FAILED_HANDLED);
    expect(out.error?.errorType).toBe('TimeoutError');
  });

  it('maps vertex-cancelled → CANCELLED', () => {
    const ev: RunEvent = { type: 'vertex-cancelled', runId: 'r', vertexId: 'v1', ts, category: 'terminal' };
    const out = mapEventToUpsert(ev, 'http.get', null, orgId, seq)!;
    expect(out.status).toBe(VertexResultStatusENUM.CANCELLED);
  });

  it('maps vertex-skipped(reason=upstream-failed) → SKIPPED with skipReason', () => {
    const ev: RunEvent = { type: 'vertex-skipped', runId: 'r', vertexId: 'v1', ts, reason: 'upstream-failed', category: 'terminal' };
    const out = mapEventToUpsert(ev, 'slack.postMessage', null, orgId, seq)!;
    expect(out.status).toBe(VertexResultStatusENUM.SKIPPED);
    expect(out.skipReason).toBe('upstream-failed');
    expect(out.reusedFromRunId).toBeNull();
  });

  it('maps vertex-skipped(reason=reused-from-prior-run) → CACHED with reusedFromRunId', () => {
    const ev: RunEvent = { type: 'vertex-skipped', runId: 'r', vertexId: 'v1', ts, reason: 'reused-from-prior-run', reusedFromRunId: 'prior-run-id', category: 'terminal' };
    const out = mapEventToUpsert(ev, 'slack.postMessage', null, orgId, seq)!;
    expect(out.status).toBe(VertexResultStatusENUM.CACHED);
    expect(out.skipReason).toBe('reused-from-prior-run');
    expect(out.reusedFromRunId).toBe('prior-run-id');
  });

  it('extracts vendor from componentId by splitting at first dot', () => {
    const ev: RunEvent = { type: 'vertex-started', runId: 'r', vertexId: 'v1', ts, category: 'terminal' };
    expect(mapEventToUpsert(ev, 'slack.postMessage', null, orgId, seq)?.vendor).toBe('slack');
    expect(mapEventToUpsert(ev, 'github.action.create', null, orgId, seq)?.vendor).toBe('github');
    expect(mapEventToUpsert(ev, 'noVendor', null, orgId, seq)?.vendor).toBeNull();
  });

  // R2 — the consumer half of the upsert key.
  describe('loopIterationPath (upsert-key discriminator)', () => {
    const builtIn = (fields: Partial<{ iterationIndex: number; loopIterationPath: string }>): RunEvent => ({ type: 'vertex-built', runId: 'r', vertexId: 'v1', ts, category: 'terminal', loopVertexId: 'L', iterationTotal: 2, ...fields });

    it('carries the path straight off the wire when the runner sends one', () => {
      const out = mapEventToUpsert(builtIn({ iterationIndex: 1, loopIterationPath: '0.1' }), 'a.b', null, orgId, seq)!;
      expect(out.loopIterationPath).toBe('0.1');
      expect(out.iterationIndex).toBe(1); // display value survives untouched
    });

    it('separates nested iterations that share an iterationIndex', () => {
      const a = mapEventToUpsert(builtIn({ iterationIndex: 0, loopIterationPath: '0.0' }), 'a.b', null, orgId, seq)!;
      const b = mapEventToUpsert(builtIn({ iterationIndex: 0, loopIterationPath: '1.0' }), 'a.b', null, orgId, seq)!;
      expect(a.iterationIndex).toBe(b.iterationIndex);
      expect(a.loopIterationPath).not.toBe(b.loopIterationPath);
    });

    it('separates the same item number of two loops that share a step (runner-200-01)', () => {
      const paths = ['L0123456789ab.0', 'Lba9876543210.0'];
      expect(paths.map((p) => mapEventToUpsert(builtIn({ iterationIndex: 0, loopIterationPath: p }), 'a.b', null, orgId, seq)!.loopIterationPath)).toEqual(paths);
    });

    it('falls back to iterationIndex-as-text for a runner predating the field', () => {
      expect(mapEventToUpsert(builtIn({ iterationIndex: 3 }), 'a.b', null, orgId, seq)!.loopIterationPath).toBe('3');
    });

    it('is null for a non-loop vertex (no iteration fields at all)', () => {
      const ev: RunEvent = { type: 'vertex-built', runId: 'r', vertexId: 'v1', ts, category: 'terminal' };
      expect(mapEventToUpsert(ev, 'a.b', null, orgId, seq)!.loopIterationPath).toBeNull();
    });

    it('rejects a malformed path and degrades to the index — a stream event has no DTO validation layer', () => {
      expect(mapEventToUpsert(builtIn({ iterationIndex: 2, loopIterationPath: "2'; DROP" }), 'a.b', null, orgId, seq)!.loopIterationPath).toBe('2');
      expect(mapEventToUpsert(builtIn({ iterationIndex: 2, loopIterationPath: '' }), 'a.b', null, orgId, seq)!.loopIterationPath).toBe('2');
      expect(mapEventToUpsert(builtIn({ iterationIndex: 2, loopIterationPath: '1.'.repeat(200) }), 'a.b', null, orgId, seq)!.loopIterationPath).toBe('2');
    });
  });
});

/**
 * The two writers converge on ONE row only if they derive the SAME key from the
 * SAME iteration. They read different wires — a Redis RunEvent vs an HTTP
 * CreateVertexPayloadDTO — so this pins agreement across both, including the
 * mixed case where one wire predates the field.
 */
describe('cross-writer key agreement (R2)', () => {
  const ts = '2026-05-08T12:00:00.000Z';

  const consumerKey = (iterationIndex: number | null, loopIterationPath?: string): string | null => {
    const ev = {
      type: 'vertex-built',
      runId: 'r',
      vertexId: 'v1',
      ts,
      category: 'terminal',
      ...(iterationIndex === null ? {} : { iterationIndex }),
      ...(loopIterationPath === undefined ? {} : { loopIterationPath }),
    } as RunEvent;
    return mapEventToUpsert(ev, 'a.b', null, 'org-1', '1')!.loopIterationPath;
  };

  const payloadKey = (iterationIndex: number | null, loopIterationPath?: string): string | null => resolveLoopIterationPath(loopIterationPath, iterationIndex);

  it.each([
    ['non-loop vertex', null, undefined],
    ['old runner, flat loop', 2, undefined],
    ['new runner, flat loop', 2, '2'],
    ['new runner, nested loop', 1, '0.1'],
    ['new runner, deeply nested', 7, '2.0.7'],
    ['malformed path from either side', 4, 'nope'],
  ] as Array<[string, number | null, string | undefined]>)('%s', (_name, iterationIndex, path) => {
    expect(payloadKey(iterationIndex, path)).toBe(consumerKey(iterationIndex, path));
  });
});

describe('FlowRunSnapshotCache', () => {
  it('hits the DB on first lookup, caches subsequent lookups for same run', async () => {
    const runs = makeSnapshotRunsMock({
      flowRunId: 'run-1',
      organizationId: 'org-1',
      flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'slack.postMessage' } }] },
    });
    const cache = new FlowRunSnapshotCache(runs as unknown as Repository<FlowRun>);
    expect((await cache.getComponent('run-1', 'v1'))?.componentId).toBe('slack.postMessage');
    expect((await cache.getComponent('run-1', 'v1'))?.componentId).toBe('slack.postMessage');
    // QueryBuilder is created once for the initial load; subsequent lookups hit the cache.
    expect(runs.createQueryBuilder).toHaveBeenCalledTimes(1);
  });

  it('returns null for unknown vertex within a known run (no DB re-hit)', async () => {
    const runs = makeSnapshotRunsMock({
      flowRunId: 'run-1',
      organizationId: 'org-1',
      flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'slack.postMessage' } }] },
    });
    const cache = new FlowRunSnapshotCache(runs as unknown as Repository<FlowRun>);
    await cache.getComponent('run-1', 'v1');
    expect(await cache.getComponent('run-1', 'unknown')).toBeNull();
    expect(runs.createQueryBuilder).toHaveBeenCalledTimes(1);
  });

  it('returns null for unknown run', async () => {
    const runs = makeSnapshotRunsMock(null);
    const cache = new FlowRunSnapshotCache(runs as unknown as Repository<FlowRun>);
    expect(await cache.getComponent('missing', 'v1')).toBeNull();
  });

  it('exposes the organization and the flow of the cached run', async () => {
    const runs = makeSnapshotRunsMock({
      flowRunId: 'r',
      organizationId: 'org-x',
      flowId: 'flow-x',
      flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] },
    });
    const cache = new FlowRunSnapshotCache(runs as unknown as Repository<FlowRun>);
    await cache.getComponent('r', 'v1');
    expect(await cache.getOrganizationId('r')).toBe('org-x');
    expect(await cache.getFlowId('r')).toBe('flow-x');
  });

  it('evicts the oldest entry when capacity is exceeded', async () => {
    const runs = makeSnapshotRunsMock((flowRunId: string) => ({
      flowRunId,
      organizationId: `org-${flowRunId}`,
      flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] },
    }));
    const cache = new FlowRunSnapshotCache(runs as unknown as Repository<FlowRun>, 2);
    await cache.getComponent('r1', 'v1');
    await cache.getComponent('r2', 'v1');
    await cache.getComponent('r3', 'v1'); // evicts r1
    // Re-asking for r1 must hit the DB again
    await cache.getComponent('r1', 'v1');
    expect(runs.createQueryBuilder).toHaveBeenCalledTimes(4);
  });

  it('extracts componentVersion from node.data', async () => {
    const runs = makeSnapshotRunsMock({
      flowRunId: 'run-1',
      organizationId: 'org-1',
      flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'slack.postMessage', componentVersion: 3 } }] },
    });
    const cache = new FlowRunSnapshotCache(runs as unknown as Repository<FlowRun>);
    expect(await cache.getComponent('run-1', 'v1')).toEqual({ componentId: 'slack.postMessage', componentVersion: 3 });
  });

  it('defaults componentVersion to 1 when node.data omits it', async () => {
    const runs = makeSnapshotRunsMock({
      flowRunId: 'run-1',
      organizationId: 'org-1',
      flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'slack.postMessage' } }] },
    });
    const cache = new FlowRunSnapshotCache(runs as unknown as Repository<FlowRun>);
    expect(await cache.getComponent('run-1', 'v1')).toEqual({ componentId: 'slack.postMessage', componentVersion: 1 });
  });

  it('mapEventToUpsert carries componentVersion onto the upsert input', () => {
    const ev = { type: 'vertex-built', runId: 'r1', vertexId: 'v1', ts: new Date().toISOString(), category: 'terminal' } as unknown as RunEvent;
    const input = mapEventToUpsert(ev, 'slack.postMessage', 3, 'org-1', '100');
    expect(input?.componentVersion).toBe(3);
  });
});

describe('FlowRunVertexResultService', () => {
  let svc: FlowRunVertexResultService;
  let writeRepo: ReturnType<typeof makeRepoMock>;
  let readRepo: ReturnType<typeof makeRepoMock>;
  let writeRuns: { findOne: jest.Mock; createQueryBuilder: jest.Mock; setSnapshotResolver: (v: SnapshotResolver) => void };
  let readRuns: { findOne: jest.Mock; createQueryBuilder: jest.Mock };
  let dataSourceMock: ReturnType<typeof makeDataSourceMock>;
  let eventsMock: { emit: jest.Mock };

  beforeEach(async () => {
    writeRepo = makeRepoMock();
    readRepo = makeRepoMock();
    // writeRuns is consumed by FlowRunSnapshotCache (which uses createQueryBuilder
    // with a @cross-org marker — see FlowRunSnapshotCache.loadRun). Provide a
    // helper `setSnapshotResolver` for the upsertFromEvent tests so they can
    // stage the row the cache will see for subsequent lookups.
    const snapshotMock = makeSnapshotRunsMock(null);
    writeRuns = {
      findOne: jest.fn(),
      createQueryBuilder: snapshotMock.createQueryBuilder,
      setSnapshotResolver: snapshotMock.setResolver,
    };
    readRuns = { findOne: jest.fn(), createQueryBuilder: jest.fn() };
    dataSourceMock = makeDataSourceMock(writeRepo);
    eventsMock = { emit: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FlowRunVertexResultService,
        { provide: getRepositoryToken(FlowRunVertexResult), useValue: writeRepo },
        { provide: getRepositoryToken(FlowRunVertexResult, 'read'), useValue: readRepo },
        { provide: getRepositoryToken(FlowRun), useValue: writeRuns },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: readRuns },
        { provide: getDataSourceToken(), useValue: dataSourceMock },
        { provide: KFEventEmitterV2, useValue: eventsMock },
      ],
    }).compile();

    svc = module.get(FlowRunVertexResultService);
  });

  describe('upsert', () => {
    it('delegates to the transactional upsertWithCost path (no broken ON CONFLICT) and keys non-loop rows with the NULL-aware predicate', async () => {
      // Capture the mgr the transaction callback runs against so we can inspect
      // the SELECT…FOR UPDATE keying.
      const mgrQuery = jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValue([]);
      dataSourceMock.transaction.mockImplementation((cb: (mgr: unknown) => Promise<unknown>) => cb({ query: mgrQuery }));

      await svc.upsert({
        organizationId: 'org-1',
        flowRunId: 'r',
        vertexId: 'v',
        loopVertexId: null,
        iterationIndex: null, // non-loop vertex
        loopIterationPath: null,
        iterationTotal: null,
        componentId: 'a.b',
        componentVersion: null,
        vendor: 'a',
        status: VertexResultStatusENUM.BUILDING,
        startedAt: new Date(),
        finishedAt: null,
        inputSummary: null,
        outputSummary: null,
        error: null,
        skipReason: null,
        reusedFromRunId: null,
        eventSeq: '100',
      });

      // Runs inside a transaction (upsertWithCost), not the broken bare ON CONFLICT query.
      expect(dataSourceMock.transaction).toHaveBeenCalledTimes(1);
      expect(writeRepo.query).not.toHaveBeenCalled();

      // BUG-QA-5: the very first round-trip bounds the transaction's waits. It
      // must precede the advisory lock, because that lock is the wait it bounds.
      const timeoutCall = mgrQuery.mock.calls[0] as [string, unknown[]];
      expect(timeoutCall[0]).toContain('set_config');
      expect(timeoutCall[1]).toEqual([`${VERTEX_UPSERT_LOCK_TIMEOUT_MS}ms`, `${VERTEX_UPSERT_STATEMENT_TIMEOUT_MS}ms`]);

      // SVC-BUG-032: the first LOCKING round-trip must be the advisory lock — it
      // has to precede the existence check, since SELECT…FOR UPDATE cannot lock a
      // row that does not exist yet (the double-INSERT / double-cost-rollup race).
      const lockCall = mgrQuery.mock.calls[1] as [string, unknown[]];
      expect(lockCall[0]).toContain('pg_advisory_xact_lock');
      expect(lockCall[1]).toEqual([vertexRowLockKey('r', 'v', null)]);

      // The next round-trip is the SELECT … FOR UPDATE existence/keying check,
      // which matches a non-loop (NULL loopIterationPath) row via the IS NULL
      // predicate — the R2 key, not iterationIndex.
      const forUpdateCall = mgrQuery.mock.calls[2] as [string, unknown[]];
      expect(forUpdateCall[0]).toContain('FOR UPDATE');
      expect(forUpdateCall[0]).toContain('IS NULL AND "loopIterationPath" IS NULL');
      expect(forUpdateCall[1][3]).toBeNull();
    });

    it('upsert persists served tierKey/tierVersion from the usage input', async () => {
      const mgrQuery = jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValue([]);
      dataSourceMock.transaction.mockImplementation((cb: (mgr: unknown) => Promise<unknown>) => cb({ query: mgrQuery }));

      const usage: UsageResultInput = {
        // 0n keeps this test on the INSERT-only path (no flow_runs cost
        // rollup round-trip) — costMicros accumulation is covered elsewhere.
        costMicros: 0n,
        usageEventId: 'evt-1',
        inputTokens: 10,
        outputTokens: 20,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        modelSlug: 'gpt5',
        providerSlug: 'openai',
        providerSource: 'KF_TIER',
        tierKey: 'FOCUS',
        tierVersion: '1.0',
        usageOccurredAt: new Date(),
        recordCount: 1,
        unpricedCallCount: 0,
      };

      await svc.upsertWithCost({
        organizationId: 'org-1',
        flowRunId: 'r',
        vertexId: 'v',
        loopVertexId: null,
        iterationIndex: null,
        loopIterationPath: null,
        iterationTotal: null,
        componentId: 'a.b',
        componentVersion: null,
        vendor: 'a',
        status: VertexResultStatusENUM.BUILT,
        startedAt: new Date(),
        finishedAt: new Date(),
        inputSummary: null,
        outputSummary: null,
        error: null,
        skipReason: null,
        reusedFromRunId: null,
        eventSeq: '100',
        usage,
      });

      const insertCall = mgrQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO "flow_run_vertex_results"'));
      expect(insertCall).toBeDefined();
      const params = insertCall![1] as unknown[];
      // Positional pins on upsertParams (0-indexed) so a future param
      // insertion/reorder that silently shifts $29/$30/$31 is caught here
      // rather than only by a presence check that survives a swap.
      expect(params[28]).toBe('KF_TIER'); // $29: providerSource
      expect(params[29]).toBe('FOCUS'); // $30: tierKey
      expect(params[30]).toBe('1.0'); // $31: tierVersion
      expect(params[31]).toBe(1); // $32: recordCount (ROULETTE-2B-FU(e))
      // SVC-BUG-038: $34 is the "usage present" gate. This event carries usage
      // with costMicros=0n (a pricing-cache MISS, i.e. a BYO/uncatalogued model),
      // which must NOT suppress the token/seq bookkeeping.
      expect(params[33]).toBe(true); // $34: usagePresent
    });

    // ---- SVC-BUG-038: usage-present, not cost, gates the row bookkeeping ----

    function zeroCostUsage(overrides: Partial<UsageResultInput> = {}): UsageResultInput {
      return {
        costMicros: 0n, // pricing-cache MISS — tokens were still spent
        usageEventId: 'evt-1',
        inputTokens: 10,
        outputTokens: 20,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        modelSlug: 'byo-model',
        providerSlug: 'ollama',
        providerSource: null,
        tierKey: null,
        tierVersion: null,
        usageOccurredAt: new Date(),
        recordCount: 1,
        unpricedCallCount: 1,
        ...overrides,
      };
    }

    function upsertInput(usage?: UsageResultInput, eventSeq = '100') {
      return {
        organizationId: 'org-1',
        flowRunId: 'r',
        vertexId: 'v',
        loopVertexId: null,
        iterationIndex: null,
        loopIterationPath: null,
        iterationTotal: null,
        componentId: 'a.b',
        componentVersion: null,
        vendor: 'a',
        status: VertexResultStatusENUM.BUILT,
        startedAt: new Date(),
        finishedAt: new Date(),
        inputSummary: null,
        outputSummary: null,
        error: null,
        skipReason: null,
        reusedFromRunId: null,
        eventSeq,
        ...(usage ? { usage } : {}),
      };
    }

    it('INSERT gates appliedEventSeqs/recordCount on $34 (usage present), never on costMicros > 0', async () => {
      const mgrQuery = jest.fn<Promise<unknown>, [string, unknown[]?]>().mockImplementation((sql: string) => Promise.resolve(sql.includes('UPDATE "flow_runs"') ? [[], 0] : []));
      dataSourceMock.transaction.mockImplementation((cb: (mgr: unknown) => Promise<unknown>) => cb({ query: mgrQuery }));

      await svc.upsertWithCost(upsertInput(zeroCostUsage()));

      const insertSql = String(mgrQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO "flow_run_vertex_results"'))![0]);
      expect(insertSql).toContain('CASE WHEN $34::boolean THEN ARRAY[$27::bigint]::bigint[] ELSE ARRAY[]::bigint[] END');
      expect(insertSql).toContain('CASE WHEN $34::boolean THEN $32::integer ELSE 0 END');
      // NEGATIVE CONTROL: the old cost gate must be gone from both CASEs — with
      // it, a pricing-miss row got appliedEventSeqs=[] and no idempotency guard.
      expect(insertSql).not.toContain('CASE WHEN $22::bigint > 0 THEN');
    });

    it('carries $34=false when the event has NO usage at all (plain status upsert)', async () => {
      const mgrQuery = jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValue([]);
      dataSourceMock.transaction.mockImplementation((cb: (mgr: unknown) => Promise<unknown>) => cb({ query: mgrQuery }));

      await svc.upsertWithCost(upsertInput());

      const params = mgrQuery.mock.calls.find((c) => String(c[0]).includes('INSERT INTO "flow_run_vertex_results"'))![1] as unknown[];
      expect(params[33]).toBe(false);
    });

    it('UPDATE accumulates tokens/seqs on the usage-present gate and keeps the PK param at $36', async () => {
      const mgrQuery = jest.fn<Promise<unknown>, [string, unknown[]?]>().mockImplementation((sql: string) => {
        // Row already exists and has NOT applied this seq -> UPDATE branch.
        if (sql.includes('FOR UPDATE')) return Promise.resolve([{ flowRunVertexResultId: 'row-1', seqApplied: false }]);
        return Promise.resolve(sql.includes('UPDATE "flow_runs"') ? [[], 0] : []);
      });
      dataSourceMock.transaction.mockImplementation((cb: (mgr: unknown) => Promise<unknown>) => cb({ query: mgrQuery }));

      await svc.upsertWithCost(upsertInput(zeroCostUsage(), '200'));

      const updateCall = mgrQuery.mock.calls.find((c) => String(c[0]).startsWith('\n          UPDATE "flow_run_vertex_results"'));
      expect(updateCall).toBeDefined();
      const updateSql = String(updateCall![0]);
      // Every accumulator moved off the cost gate...
      expect(updateSql).not.toContain('$22::bigint > 0 AND NOT');
      for (const col of ['"inputTokens"', '"outputTokens"', '"cacheCreationTokens"', '"cacheReadTokens"', '"costMicros"', '"appliedEventSeqs"', '"recordCount"', '"unpricedCallCount"']) {
        expect(updateSql).toContain(col);
      }
      // Exactly EIGHT accumulators are gated: the 4 token columns, costMicros,
      // appliedEventSeqs, recordCount and unpricedCallCount. A future column that forgets the gate
      // (or one that loses it) moves this count.
      expect(updateSql.match(/\$34::boolean AND NOT \(\$27::bigint = ANY\("appliedEventSeqs"\)\)/g)).toHaveLength(8);
      // ...and the out-of-order gate lets a zero-cost usage event through too.
      expect(updateSql).toContain('AND ("eventSeq" <= $17::bigint OR $34::boolean)');
      // The params appended at the end shifted the PK predicate to $36.
      expect(updateSql).toContain('WHERE "flowRunVertexResultId" = $36');
      const updateParams = updateCall![1] as unknown[];
      expect(updateParams[33]).toBe(true); // $34
      expect(updateParams[34]).toBe(1); // $35: unpricedCallCount
      expect(updateParams[35]).toBe('row-1'); // $36
    });

    it('does NOT touch flow_runs for a usage event that cost nothing', async () => {
      const mgrQuery = jest.fn<Promise<unknown>, [string, unknown[]?]>().mockResolvedValue([]);
      dataSourceMock.transaction.mockImplementation((cb: (mgr: unknown) => Promise<unknown>) => cb({ query: mgrQuery }));

      await svc.upsertWithCost(upsertInput(zeroCostUsage({ unpricedCallCount: 0 })));
      expect(mgrQuery.mock.calls.some((c) => String(c[0]).includes('UPDATE "flow_runs"'))).toBe(false);
    });

    it('counts a call without a price on the run, and tells nobody that the cost has changed', async () => {
      const mgrQuery = jest.fn<Promise<unknown>, [string, unknown[]?]>().mockImplementation((sql: string) => Promise.resolve(sql.includes('UPDATE "flow_runs"') ? [[{ totalCostMicros: '500' }], 1] : []));
      dataSourceMock.transaction.mockImplementation((cb: (mgr: unknown) => Promise<unknown>) => cb({ query: mgrQuery }));

      await svc.upsertWithCost(upsertInput(zeroCostUsage()));

      expect(mgrQuery.mock.calls.find((c) => String(c[0]).includes('UPDATE "flow_runs"'))?.[1]).toEqual(['0', 1, 'r', 'org-1']);
      expect(eventsMock.emit).not.toHaveBeenCalledWith('run.cost_rolled_up', expect.anything());
    });

    it('DOES roll money onto flow_runs when the usage carries a real cost', async () => {
      const mgrQuery = jest.fn<Promise<unknown>, [string, unknown[]?]>().mockImplementation((sql: string) => {
        if (sql.includes('UPDATE "flow_runs"')) return Promise.resolve([[{ totalCostMicros: '500' }], 1]);
        return Promise.resolve([]);
      });
      dataSourceMock.transaction.mockImplementation((cb: (mgr: unknown) => Promise<unknown>) => cb({ query: mgrQuery }));

      await svc.upsertWithCost(upsertInput(zeroCostUsage({ costMicros: 500n })));

      expect(mgrQuery.mock.calls.some((c) => String(c[0]).includes('UPDATE "flow_runs"'))).toBe(true);
    });
  });

  describe('setUsageEventId (M7)', () => {
    it('scopes the update to the single iteration row whose appliedEventSeqs contains the eventSeq', async () => {
      await svc.setUsageEventId('org-1', 'r1', 'v1', '42', 'usage-evt-1');

      expect(writeRepo.createQueryBuilder).toHaveBeenCalledTimes(1);
      const qb = writeRepo.createQueryBuilder.mock.results[0].value as MockQb;
      expect(qb.update).toHaveBeenCalled();
      expect(qb.calls.setValue).toEqual({ usageEventId: 'usage-evt-1' });
      const clauses = qb.calls.whereClauses;
      // Must filter by flowRunId AND vertexId AND the eventSeq membership — NOT
      // a bare (flowRunId, vertexId) that would hit every loop iteration row.
      expect(clauses.some((c) => c.clause.includes('flowRunId') && c.params?.flowRunId === 'r1')).toBe(true);
      expect(clauses.some((c) => c.clause.includes('vertexId') && c.params?.vertexId === 'v1')).toBe(true);
      expect(clauses.some((c) => c.clause.includes('appliedEventSeqs') && c.params?.eventSeq === '42')).toBe(true);
      expect(qb.execute).toHaveBeenCalled();
    });

    it('scopes the UPDATE by organizationId so it cannot write across orgs (raw QueryBuilder bypasses the org-filter guard)', async () => {
      await svc.setUsageEventId('org-1', 'r1', 'v1', '42', 'usage-evt-1');

      const qb = writeRepo.createQueryBuilder.mock.results[0].value as MockQb;
      const clauses = qb.calls.whereClauses;
      // The organizationId predicate is the DB-layer defense: a corrupted/replayed
      // retry-queue job carrying a cross-org flowRunId must NOT write onto another
      // org's vertex-result row.
      expect(clauses.some((c) => c.clause.includes('organizationId') && c.params?.orgId === 'org-1')).toBe(true);
    });

    it('binds eventSeq as the EXACT string and casts ::bigint in SQL so values above 2^53 match (P0.3 billing-integrity)', async () => {
      // `appliedEventSeqs` is a Postgres bigint[]. eventSeq is folded as
      // `ms * 1e5 + seq` (~1.7e17) which exceeds Number.MAX_SAFE_INTEGER (2^53 ≈
      // 9.0e15). If the value is ever coerced through Number(...), it rounds and
      // `:eventSeq = ANY("appliedEventSeqs")` matches ZERO rows — the backfill
      // UPDATE silently no-ops and the row's usageEventId is never set (a billing
      // data-integrity bug). The value MUST travel as a string and be cast in SQL.
      const bigSeq = '170000000000000123'; // > 2^53; round-trips lossily through Number()
      expect(bigSeq).not.toBe(String(Number(bigSeq))); // sanity: Number() would corrupt it

      await svc.setUsageEventId('org-1', 'r1', 'v1', bigSeq, 'usage-evt-big');

      const qb = writeRepo.createQueryBuilder.mock.results[0].value as MockQb;
      const seqClause = qb.calls.whereClauses.find((c) => c.clause.includes('appliedEventSeqs'));
      expect(seqClause).toBeDefined();
      // The bound param is the exact string (no precision loss), not a number.
      expect(seqClause?.params?.eventSeq).toBe(bigSeq);
      expect(typeof seqClause?.params?.eventSeq).toBe('string');
      // The comparison casts the text param to bigint so it compares element-wise
      // against the bigint[] column.
      expect(seqClause?.clause).toContain('::bigint');
      expect(seqClause?.clause).toContain('ANY("appliedEventSeqs")');
    });
  });

  describe('parkEventSeq (ROULETTE-2B 8b)', () => {
    it('parkEventSeq appends the seq to parkedEventSeqs, org-scoped and idempotently', async () => {
      writeRepo.query.mockResolvedValue([]);
      await svc.parkEventSeq('org-1', 'run-1', 'v-1', '170000000000000123');

      expect(writeRepo.query).toHaveBeenCalledTimes(1);
      const [sql, params] = writeRepo.query.mock.calls[0];
      expect(String(sql)).toMatch(/array_append\("parkedEventSeqs", \$4::bigint\)/);
      expect(String(sql)).toMatch(/"organizationId" = \$3/); // org-scoped (passes MissingOrgFilter guard)
      expect(String(sql)).toMatch(/\$4::bigint = ANY\("appliedEventSeqs"\)/); // only parks applied seqs
      expect(String(sql)).toMatch(/NOT \(\$4::bigint = ANY\("parkedEventSeqs"\)\)/); // idempotent
      expect(params).toEqual(['run-1', 'v-1', 'org-1', '170000000000000123']);
    });
  });

  describe('upsertFromEvent', () => {
    it('runs the upsert when componentId + orgId are resolved', async () => {
      writeRuns.setSnapshotResolver({
        flowRunId: 'r1',
        organizationId: 'org-1',
        flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'slack.postMessage' } }] },
      });
      const ev: RunEvent = { type: 'vertex-started', runId: 'r1', vertexId: 'v1', ts: '2026-05-08T12:00:00Z', category: 'terminal' };
      const wrote = await svc.upsertFromEvent(ev, '500');
      expect(wrote).toBe(true);
      // upsertFromEvent now delegates to upsertWithCost which uses dataSource.transaction
      expect(dataSourceMock.transaction).toHaveBeenCalledTimes(1);
    });

    it('skips run-started events (returns false)', async () => {
      const ev: RunEvent = { type: 'run-started', runId: 'r1', ts: '2026-05-08T12:00:00Z', category: 'terminal' };
      const wrote = await svc.upsertFromEvent(ev, '500');
      expect(wrote).toBe(false);
      expect(writeRepo.query).not.toHaveBeenCalled();
    });

    it('skips events whose vertex is not in the snapshot', async () => {
      writeRuns.setSnapshotResolver({
        flowRunId: 'r1',
        organizationId: 'org-1',
        flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] },
      });
      const ev: RunEvent = { type: 'vertex-started', runId: 'r1', vertexId: 'unknown', ts: '2026-05-08T12:00:00Z', category: 'terminal' };
      const wrote = await svc.upsertFromEvent(ev, '500');
      expect(wrote).toBe(false);
      expect(writeRepo.query).not.toHaveBeenCalled();
    });
  });

  describe('findByRunId', () => {
    it('throws NotFoundException (404, "don\'t confirm existence") when run is missing or in another org — svc-flows-runs-9', async () => {
      readRuns.findOne.mockResolvedValue(null);
      await expect(svc.findByRunId('org-1', 'run-1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('queries the read replica with org+run scope and returns DTOs ordered by eventSeq ASC (svc-18-F7: excludes empty-componentId stub rows)', async () => {
      readRuns.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      const sample: Partial<FlowRunVertexResult> = {
        flowRunVertexResultId: 'rv-1',
        organizationId: 'org-1',
        flowRunId: 'run-1',
        vertexId: 'v1',
        componentId: 'slack.postMessage',
        vendor: 'slack',
        status: VertexResultStatusENUM.BUILT,
        startedAt: new Date('2026-05-08T12:00:00.000Z'),
        finishedAt: new Date('2026-05-08T12:00:01.000Z'),
        durationMs: 1000,
        inputSummary: null,
        outputSummary: { keys: ['ok'], size: 4 },
        error: null,
        skipReason: null,
        reusedFromRunId: null,
        eventSeq: '12345',
        createdAt: new Date('2026-05-08T12:00:01.500Z'),
      };
      // svc-18-F7: findByRunId now uses createQueryBuilder to filter out stub rows
      // (eventSeq='0', componentId='') so they never appear in the snapshot viewer.
      const getMany = jest.fn().mockResolvedValue([sample]);
      const limit = jest.fn().mockReturnValue({ getMany });
      const orderBy = jest.fn().mockReturnValue({ limit });
      const andWhere2 = jest.fn().mockReturnValue({ orderBy });
      const andWhere1 = jest.fn().mockReturnValue({ andWhere: andWhere2 });
      const where = jest.fn().mockReturnValue({ andWhere: andWhere1 });
      // This test exercises findByRunId's distinct where/andWhere/orderBy/getMany chain,
      // not the delete-style MockQb shape makeRepoMock() declares createQueryBuilder as —
      // so the replacement mock is cast to the declared field type at the assignment site.
      readRepo.createQueryBuilder = jest.fn().mockReturnValue({ where }) as jest.Mock<MockQb, []>;
      const { results: dtos, truncated } = await svc.listByRunId('org-1', 'run-1');
      expect(truncated).toBe(false);
      // Verify the QB is rooted on the read repo, not find().
      expect(readRepo.createQueryBuilder).toHaveBeenCalledWith('r');
      expect(where).toHaveBeenCalledWith('r.flowRunId = :flowRunId', { flowRunId: 'run-1' });
      expect(andWhere1).toHaveBeenCalledWith('r.organizationId = :organizationId', { organizationId: 'org-1' });
      // The stub-exclusion predicate must be present.
      expect(andWhere2).toHaveBeenCalledWith(expect.stringContaining('eventSeq'));
      expect(orderBy).toHaveBeenCalledWith('r.eventSeq', 'ASC');
      // SVC-PERF-015: the list is capped so a pathological loop can't return
      // an unbounded row set.
      expect(limit).toHaveBeenCalledWith(VERTEX_RESULTS_LIST_CAP + 1);
      expect(dtos).toHaveLength(1);
      expect(dtos[0].flowRunVertexResultId).toBe('rv-1');
      expect(dtos[0].outputSummary).toEqual({ keys: ['ok'], size: 4 });
      expect(dtos[0].startedAt).toBe('2026-05-08T12:00:00.000Z');

      getMany.mockResolvedValue(Array.from({ length: VERTEX_RESULTS_LIST_CAP + 1 }, () => sample));
      const more = await svc.listByRunId('org-1', 'run-1');
      expect(more.truncated).toBe(true);
      expect(more.results).toHaveLength(VERTEX_RESULTS_LIST_CAP);
    });
  });

  describe('upsertPayload (svc-flows-runs-2 — vertexId forgery guard)', () => {
    // Build a chainable QB whose getOne() resolves a staged value. Used for the
    // readRuns orgId lookup and the repo existing-row lookup. Typed as the same
    // jest.Mock<MockQb, []> the repo/runs mocks use so assignment is type-safe.
    function stageGetOne(value: unknown): jest.Mock<MockQb, []> {
      const qb = {
        comment: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(value),
      } as unknown as MockQb;
      return jest.fn(() => qb);
    }

    /**
     * `upsertPayload` runs inside a transaction that issues two preamble
     * statements before it does any real work — the wait bounds (BUG-QA-5) and
     * then the advisory lock (SVC-BUG-032) — so the writer mock sees three kinds
     * of `query` call. These helpers separate them rather than indexing blindly.
     */
    const isPreambleCall = (sql: string): boolean => sql.includes('pg_advisory_xact_lock') || sql.includes('set_config');
    const rowLookupCalls = (): Array<[string, unknown[]]> => writeRepo.query.mock.calls.filter((c) => !isPreambleCall(String(c[0]))) as Array<[string, unknown[]]>;
    const advisoryLockCalls = (): Array<[string, unknown[]]> => writeRepo.query.mock.calls.filter((c) => String(c[0]).includes('pg_advisory_xact_lock')) as Array<[string, unknown[]]>;
    const timeoutCalls = (): Array<[string, unknown[]]> => writeRepo.query.mock.calls.filter((c) => String(c[0]).includes('set_config')) as Array<[string, unknown[]]>;

    beforeEach(() => {
      // readRuns resolves the orgId row for the run.
      readRuns.createQueryBuilder = stageGetOne({ flowRunId: 'run-1', organizationId: 'org-1' });
      // The existing-row SELECT is now a raw NULL-safe query (VERTEX_PAYLOAD_ROW_LOOKUP_SQL);
      // default it to [] (no row) so the INSERT (stub) path runs unless a test stages a match.
      writeRepo.query.mockResolvedValue([]);
      writeRepo.insert.mockResolvedValue(undefined);
      writeRepo.update.mockResolvedValue(undefined);
    });

    // SVC-BUG-032 / SVC-BUG-039: this path and the run-events consumer must take
    // the SAME advisory lock on the SAME key, or their concurrent SELECT-misses
    // both INSERT (duplicate rows; the old isPgUniqueViolation catch could never
    // fire because a RANGE-partitioned table admits no unique index on the triple).
    it('takes the shared advisory lock on the upsert key before the existence lookup', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: 1, loopIterationPath: '0.1', inputPayload: { a: 1 } });

      expect(dataSourceMock.transaction).toHaveBeenCalledTimes(1);
      // Bounds first, lock second, lookup third — the lock before the lookup is
      // what makes it an arbiter; the bounds before the lock are what stop it
      // waiting forever (BUG-QA-5).
      expect(String(writeRepo.query.mock.calls[0][0])).toContain('set_config');
      expect(String(writeRepo.query.mock.calls[1][0])).toContain('pg_advisory_xact_lock');
      expect(advisoryLockCalls()).toHaveLength(1);
      expect(advisoryLockCalls()[0][1]).toEqual([vertexRowLockKey('run-1', 'v1', '0.1')]);
      // ...and it is the IDENTICAL key the consumer's upsertWithCost locks on.
      expect(vertexRowLockKey('run-1', 'v1', '0.1')).toBe(vertexRowLockKey('run-1', 'v1', '0.1'));
    });

    // SVC-BUG-NUL regression guard. The key is passed as a query PARAMETER to
    // pg_advisory_xact_lock, and Postgres rejects 0x00 in text params with
    // 'invalid byte sequence for encoding "UTF8": 0x00'. The original separator
    // was a LITERAL NUL, so every upsertWithCost threw against a real database —
    // invisible to this file's mocked `query`, and only caught once the
    // testcontainers int-specs were finally executed. Assert on the produced
    // STRING, not on the DB, so the unit tier can hold the invariant.
    it('SVC-BUG-NUL: the lock key contains no NUL byte (Postgres rejects 0x00 in text params)', () => {
      const keys = [vertexRowLockKey('run-1', 'v1', '0.1'), vertexRowLockKey('run-1', 'v1', null), vertexRowLockKey('run-1', 'v1', '')];
      for (const k of keys) {
        expect(k).not.toContain('\u0000');
        expect(k.split('\u001F')).toHaveLength(4); // separator still delimits all 4 parts
      }
      // The distinctness the separator exists to guarantee still holds.
      expect(vertexRowLockKey('a', 'b', null)).not.toBe(vertexRowLockKey('a\u001Fb', '', null));
      // NULL and empty-string paths intentionally collapse to one key.
      expect(vertexRowLockKey('r', 'v', null)).toBe(vertexRowLockKey('r', 'v', ''));
    });

    it('locks the same key a non-loop consumer row uses (NULL path === no path)', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: null, inputPayload: { a: 1 } });

      expect(advisoryLockCalls()[0][1]).toEqual([vertexRowLockKey('run-1', 'v1', null)]);
    });

    it('throws BadRequestException when vertexId is NOT in the run flowSnapshot (phantom-vertex forgery)', async () => {
      // snapshotCache (writeRuns) returns a snapshot with nodes v1/v2 only.
      writeRuns.setSnapshotResolver({
        flowRunId: 'run-1',
        organizationId: 'org-1',
        flowSnapshot: {
          nodes: [
            { id: 'v1', data: { componentId: 'a.b' } },
            { id: 'v2', data: {} },
          ],
        },
      });

      await expect(svc.upsertPayload('run-1', { vertexId: 'attacker-vertex', iterationIndex: 0, outputPayload: { evil: true } })).rejects.toBeInstanceOf(BadRequestException);
      expect(writeRepo.insert).not.toHaveBeenCalled();
    });

    it('allows a vertexId that IS present in the flowSnapshot', async () => {
      writeRuns.setSnapshotResolver({
        flowRunId: 'run-1',
        organizationId: 'org-1',
        flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] },
      });

      const res = await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: 0, outputPayload: { ok: true } });
      expect(res).toEqual({ organizationId: 'org-1' });
      expect(writeRepo.insert).toHaveBeenCalledTimes(1);
    });

    it('stores a payload with characters that jsonb refuses, without them (svc-914-06)', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });
      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: 0, inputPayload: { a: 'x\0' }, outputPayload: { b: '\uD83D' } });
      expect(writeRepo.insert).toHaveBeenCalledWith(expect.objectContaining({ inputPayload: { a: 'x\uFFFD' }, outputPayload: { b: '\uFFFD' } }));
    });

    it('allows the write when the snapshot has no usable node set (empty graph → cannot validate, runner is trust boundary)', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [] } });

      const res = await svc.upsertPayload('run-1', { vertexId: 'whatever', iterationIndex: 0, inputPayload: { x: 1 } });
      expect(res).toEqual({ organizationId: 'org-1' });
      expect(writeRepo.insert).toHaveBeenCalledTimes(1);
    });

    it('throws NotFoundException when the run does not exist', async () => {
      readRuns.createQueryBuilder = stageGetOne(null);
      await expect(svc.upsertPayload('missing-run', { vertexId: 'v1', iterationIndex: 0 })).rejects.toBeInstanceOf(NotFoundException);
    });

    // VERTEXFIX: NULL-safe iterationIndex lookup. A non-loop vertex now carries
    // iterationIndex=null both here and in the consumer-created row, so the
    // lookup must MATCH the existing NULL row and UPDATE it — not INSERT a
    // duplicate BUILDING stub (the pre-fix bug where `= 0` never matched NULL).
    it('null iterationIndex + consumer-created NULL row present → UPDATE, no duplicate stub INSERT', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });
      // Consumer already wrote the NULL-keyed row; the NULL-safe lookup finds it.
      writeRepo.query.mockResolvedValue([{ flowRunVertexResultId: 'consumer-row' }]);

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: null, outputPayload: { ok: true } });

      expect(writeRepo.update).toHaveBeenCalledWith('consumer-row', expect.objectContaining({ outputPayload: { ok: true } }));
      expect(writeRepo.insert).not.toHaveBeenCalled();
      // The lookup used the NULL-safe predicate and bound a null path param.
      const [sql, params] = rowLookupCalls()[0];
      expect(sql).toMatch(/"loopIterationPath" IS NULL/);
      expect(params).toEqual(['run-1', 'v1', null]);
    });

    it('null iterationIndex + no existing row → INSERT stub keyed NULL (not 0)', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });
      writeRepo.query.mockResolvedValue([]); // no row yet

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: null, inputPayload: { a: 1 } });

      expect(writeRepo.insert).toHaveBeenCalledTimes(1);
      expect(writeRepo.insert.mock.calls[0][0]).toMatchObject({ vertexId: 'v1', iterationIndex: null, loopIterationPath: null, componentId: '', eventSeq: '0' });
    });

    it('numeric iterationIndex still matches the exact loop-iteration row (loop rows unaffected)', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });
      writeRepo.query.mockResolvedValue([{ flowRunVertexResultId: 'loop-iter-2' }]);

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: 2, outputPayload: { ok: true } });

      expect(writeRepo.update).toHaveBeenCalledWith('loop-iter-2', expect.objectContaining({ outputPayload: { ok: true } }));
      expect(writeRepo.insert).not.toHaveBeenCalled();
      // No path on the wire (old runner) → the key falls back to the index as text.
      expect(rowLookupCalls()[0][1]).toEqual(['run-1', 'v1', '2']);
    });

    // R2 — the payload writer must key on the path, not the index, or nested
    // iterations sharing an iterationIndex overwrite each other.
    // BUG-QA-5. This path is the OTHER contender for the advisory lock, so an
    // unbounded wait here is an unbounded stall in the strictly-serial consumer.
    // The bounds must be set BEFORE the lock, because that lock is the wait they
    // bound — assert the ordering, not just the presence.
    it('bounds the transaction with lock_timeout + statement_timeout before taking the lock', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: null, inputPayload: { a: 1 } });

      expect(timeoutCalls()).toHaveLength(1);
      const [sql, params] = timeoutCalls()[0];
      // Durations travel as BIND PARAMS (`SET LOCAL` cannot take them), so they
      // must never appear interpolated into the statement text.
      expect(sql).toContain(`set_config('lock_timeout', $1, true)`);
      expect(sql).toContain(`set_config('statement_timeout', $2, true)`);
      expect(params).toEqual([`${VERTEX_UPSERT_LOCK_TIMEOUT_MS}ms`, `${VERTEX_UPSERT_STATEMENT_TIMEOUT_MS}ms`]);
      // statement_timeout is the OUTER bound: if it fired first, the lock wait
      // would die before it could report the more specific lock_not_available.
      expect(VERTEX_UPSERT_STATEMENT_TIMEOUT_MS).toBeGreaterThan(VERTEX_UPSERT_LOCK_TIMEOUT_MS);
    });

    // BUG-QA-5: the stub's two sentinel columns are a CONTRACT with the read
    // path (`isPendingEventSyncRow`), not incidental placeholder values. If a
    // future edit "tidies" componentId to a real id or eventSeq to a real seq,
    // the row becomes indistinguishable from a consumer-written one and the run
    // inspector goes back to reporting an interrupted worker on healthy runs.
    it('marks the stub row with the pendingEventSync sentinels, and the read path recognises it', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });
      writeRepo.query.mockResolvedValue([]); // no row yet → stub INSERT

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: null, outputPayload: { ok: true } });

      const inserted = writeRepo.insert.mock.calls[0][0] as { componentId: string; eventSeq: string; status: VertexResultStatusENUM };
      expect(inserted.componentId).toBe(PENDING_EVENT_SYNC_COMPONENT_ID);
      expect(inserted.eventSeq).toBe(PENDING_EVENT_SYNC_EVENT_SEQ);
      // The status is still a fabricated BUILDING (no new enum member without a
      // migration) — which is exactly why the row must be flagged.
      expect(inserted.status).toBe(VertexResultStatusENUM.BUILDING);
      expect(isPendingEventSyncRow(inserted)).toBe(true);
    });

    it('keys the lookup on the DTO loopIterationPath when the runner sends one', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });
      writeRepo.query.mockResolvedValue([]);

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: 1, loopIterationPath: '0.1', inputPayload: { a: 1 } });

      expect(rowLookupCalls()[0][1]).toEqual(['run-1', 'v1', '0.1']);
      expect(writeRepo.insert.mock.calls[0][0]).toMatchObject({ iterationIndex: 1, loopIterationPath: '0.1' });
    });

    it('two nested iterations sharing an iterationIndex produce DIFFERENT lookup keys', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });
      writeRepo.query.mockResolvedValue([]);

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: 0, loopIterationPath: '0.0', inputPayload: { outer: 0 } });
      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: 0, loopIterationPath: '1.0', inputPayload: { outer: 1 } });

      const keys = rowLookupCalls().map((c) => c[1][2]);
      expect(keys).toEqual(['0.0', '1.0']);
      expect(writeRepo.insert).toHaveBeenCalledTimes(2);
    });

    it('keeps a row for each loop that a step runs in (runner-200-01)', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });
      writeRepo.query.mockResolvedValue([]);
      const paths = ['L0123456789ab.0', 'Lba9876543210.0'];

      for (const loopIterationPath of paths) await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: 0, loopIterationPath, inputPayload: {} });

      expect(rowLookupCalls().map((c) => c[1][2])).toEqual(paths);
      expect(writeRepo.insert.mock.calls.map((c) => (c[0] as { loopIterationPath: string }).loopIterationPath)).toEqual(paths);
    });

    it('falls back to the index when the path is malformed, rather than keying on junk', async () => {
      writeRuns.setSnapshotResolver({ flowRunId: 'run-1', organizationId: 'org-1', flowSnapshot: { nodes: [{ id: 'v1', data: { componentId: 'a.b' } }] } });
      writeRepo.query.mockResolvedValue([]);

      await svc.upsertPayload('run-1', { vertexId: 'v1', iterationIndex: 3, loopIterationPath: '3; DROP TABLE', inputPayload: { a: 1 } });

      expect(rowLookupCalls()[0][1]).toEqual(['run-1', 'v1', '3']);
    });
  });

  describe('findPayload (VERTEXFIX Task 6 — NULL-safe read path)', () => {
    it('throws NotFoundException when run is missing or in another org', async () => {
      readRuns.findOne.mockResolvedValue(null);
      await expect(svc.findPayload('org-1', 'run-1', 'v1', null)).rejects.toBeInstanceOf(NotFoundException);
      expect(readRepo.query).not.toHaveBeenCalled();
    });

    it('null iterationIndex binds a null param and returns the NULL-keyed (non-loop) row', async () => {
      readRuns.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      readRepo.query.mockResolvedValue([{ flowRunVertexResultId: 'rv-1', inputPayload: { a: 1 }, outputPayload: { b: 2 }, payloadPurgedAt: null }]);

      const result = await svc.findPayload('org-1', 'run-1', 'v1', null);

      expect(result).toEqual({ inputPayload: { a: 1 }, outputPayload: { b: 2 }, payloadPurgedAt: null });
      const [sql, params] = readRepo.query.mock.calls[0] as [string, unknown[]];
      // NULL-safe fallback predicate, used when no path is supplied.
      expect(sql).toMatch(/"iterationIndex" = \$5 OR \(\$5::integer IS NULL AND "iterationIndex" IS NULL\)/);
      expect(params).toEqual(['run-1', 'v1', 'org-1', null, null]);
    });

    it('numeric iterationIndex binds the exact loop-iteration index', async () => {
      readRuns.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      readRepo.query.mockResolvedValue([{ flowRunVertexResultId: 'rv-loop-2', inputPayload: null, outputPayload: { ok: true }, payloadPurgedAt: null }]);

      const result = await svc.findPayload('org-1', 'run-1', 'v1', 2);

      expect(result.outputPayload).toEqual({ ok: true });
      const [, params] = readRepo.query.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual(['run-1', 'v1', 'org-1', null, 2]);
    });

    it('binds loopIterationPath when supplied, addressing one nested iteration exactly (R2)', async () => {
      readRuns.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      readRepo.query.mockResolvedValue([{ flowRunVertexResultId: 'rv-1-1', inputPayload: null, outputPayload: { ok: true }, payloadPurgedAt: null }]);

      await svc.findPayload('org-1', 'run-1', 'v1', 1, '1.1');

      const [sql, params] = readRepo.query.mock.calls[0] as [string, unknown[]];
      expect(sql).toMatch(/\$4::text IS NOT NULL AND "loopIterationPath" = \$4/);
      expect(params).toEqual(['run-1', 'v1', 'org-1', '1.1', 1]);
    });

    it('degrades a malformed path to the iterationIndex fallback rather than matching nothing', async () => {
      readRuns.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      readRepo.query.mockResolvedValue([{ flowRunVertexResultId: 'rv-1', inputPayload: null, outputPayload: null, payloadPurgedAt: null }]);

      await svc.findPayload('org-1', 'run-1', 'v1', 1, 'not-a-path');

      expect((readRepo.query.mock.calls[0] as [string, unknown[]])[1]).toEqual(['run-1', 'v1', 'org-1', null, 1]);
    });

    it('throws NotFoundException when no row matches (e.g. explicit iterationIndex=0 request against a NULL-keyed-only vertex — strict back-compat semantics)', async () => {
      readRuns.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      readRepo.query.mockResolvedValue([]); // only a NULL-keyed row exists; iterationIndex=0 does not match it
      await expect(svc.findPayload('org-1', 'run-1', 'v1', 0)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('returns a non-null payloadPurgedAt as an ISO string when the retention worker has purged payloads', async () => {
      readRuns.findOne.mockResolvedValue({ flowRunId: 'run-1' });
      readRepo.query.mockResolvedValue([{ flowRunVertexResultId: 'rv-1', inputPayload: null, outputPayload: null, payloadPurgedAt: new Date('2026-07-20T00:00:00.000Z') }]);

      const result = await svc.findPayload('org-1', 'run-1', 'v1', null);

      expect(result).toEqual({ inputPayload: null, outputPayload: null, payloadPurgedAt: '2026-07-20T00:00:00.000Z' });
    });
  });

  describe('pruneOlderThanDays', () => {
    it('iterates batched DELETEs until affected drops to 0', async () => {
      const exec = jest.fn().mockResolvedValueOnce({ affected: 10000 }).mockResolvedValueOnce({ affected: 5000 }).mockResolvedValueOnce({ affected: 0 });
      writeRepo.createQueryBuilder = jest.fn((): MockQb => ({
        calls: { whereClauses: [] },
        delete: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        comment: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: exec,
      }));
      const deleted = await svc.pruneOlderThanDays(90);
      expect(deleted).toBe(15000);
      expect(exec).toHaveBeenCalledTimes(3);
    });

    it('uses the @cross-org TTL prune comment marker on the DELETE', async () => {
      const builder: MockQb = {
        calls: { whereClauses: [] },
        delete: jest.fn().mockReturnThis(),
        update: jest.fn().mockReturnThis(),
        from: jest.fn().mockReturnThis(),
        comment: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 0 }),
      };
      writeRepo.createQueryBuilder = jest.fn((): MockQb => builder);
      await svc.pruneOlderThanDays(90);
      expect(builder.comment).toHaveBeenCalledWith('@cross-org: TTL prune across all orgs');
    });
  });
});

describe('toDTO', () => {
  it('serializes Date → ISO string and bigint → string', () => {
    const row = {
      flowRunVertexResultId: 'rv',
      organizationId: 'org',
      flowRunId: 'r',
      vertexId: 'v',
      componentId: 'a.b',
      vendor: 'a',
      status: VertexResultStatusENUM.BUILT,
      startedAt: new Date('2026-01-01T00:00:00.000Z'),
      finishedAt: null,
      durationMs: 250,
      inputSummary: null,
      outputSummary: null,
      error: null,
      skipReason: null,
      reusedFromRunId: null,
      eventSeq: '999',
      createdAt: new Date('2026-01-01T00:00:00.500Z'),
      unpricedCallCount: 2,
    } as unknown as FlowRunVertexResult;
    const dto = toDTO(row);
    expect(dto.startedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(dto.finishedAt).toBeNull();
    expect(dto.eventSeq).toBe('999');
    expect(dto.unpricedCallCount).toBe(2);
    expect(dto.createdAt).toBe('2026-01-01T00:00:00.500Z');
  });

  /**
   * BUG-QA-5 — `pendingEventSync` separates "svc has not persisted this vertex's
   * events yet" from "the vertex is running". They were the same wire value
   * before, and the run inspector read the stub's fabricated BUILDING as an
   * interrupted worker on runs that had already succeeded.
   *
   * The negative controls carry the weight here. A predicate that simply
   * returned `true` would satisfy the positive case, so every realistic
   * consumer-written row is asserted to come back `false` — including a
   * genuinely in-flight BUILDING one, which is the case most easily confused
   * with the stub and the one a naive `status === BUILDING` check would break.
   */
  describe('pendingEventSync (BUG-QA-5)', () => {
    const rowWith = (over: Partial<FlowRunVertexResult>): FlowRunVertexResult =>
      ({
        flowRunVertexResultId: 'rv',
        organizationId: 'org',
        flowRunId: 'r',
        vertexId: 'v',
        componentId: 'core.http',
        vendor: null,
        status: VertexResultStatusENUM.BUILT,
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        inputSummary: null,
        outputSummary: null,
        error: null,
        skipReason: null,
        reusedFromRunId: null,
        eventSeq: '171497280012300000',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        ...over,
      }) as unknown as FlowRunVertexResult;

    it('flags the payload-path stub — both sentinels present', () => {
      const stub = rowWith({ componentId: PENDING_EVENT_SYNC_COMPONENT_ID, eventSeq: PENDING_EVENT_SYNC_EVENT_SEQ, status: VertexResultStatusENUM.BUILDING });
      expect(isPendingEventSyncRow(stub)).toBe(true);
      expect(toDTO(stub).pendingEventSync).toBe(true);
    });

    // NEGATIVE CONTROL, and the important one: a vertex the consumer has
    // observed as genuinely mid-execution. Same status as the stub, real
    // eventSeq — it must NOT be flagged, or the UI would suppress live progress.
    it('does NOT flag a real BUILDING row written by the run-events consumer', () => {
      const live = rowWith({ status: VertexResultStatusENUM.BUILDING });
      expect(isPendingEventSyncRow(live)).toBe(false);
      expect(toDTO(live).pendingEventSync).toBe(false);
    });

    it('does NOT flag terminal rows', () => {
      for (const status of [VertexResultStatusENUM.BUILT, VertexResultStatusENUM.FAILED, VertexResultStatusENUM.FAILED_HANDLED]) {
        expect(toDTO(rowWith({ status })).pendingEventSync).toBe(false);
      }
    });

    // Each sentinel alone is NOT enough. A consumer write whose snapshot lookup
    // yielded no componentId still carries a real eventSeq, and the consumer's
    // UPDATE sets both fields in one statement — so a half-match can only ever
    // be a consumer row, never a stub.
    it('does NOT flag a row that matches only one sentinel', () => {
      expect(isPendingEventSyncRow(rowWith({ componentId: PENDING_EVENT_SYNC_COMPONENT_ID }))).toBe(false);
      expect(isPendingEventSyncRow(rowWith({ eventSeq: PENDING_EVENT_SYNC_EVENT_SEQ }))).toBe(false);
    });

    // The flag is self-healing: the consumer's UPDATE clears both sentinels, so
    // the very next read of the same row reports false without any repair pass.
    it('clears once the consumer fills in componentId + eventSeq', () => {
      const healed = rowWith({ componentId: 'core.http', eventSeq: '171497280012300000', status: VertexResultStatusENUM.BUILT });
      expect(toDTO(healed).pendingEventSync).toBe(false);
    });

    // pg returns bigint columns as strings, but a mocked/int-typed row can hand
    // back a number — the predicate must not become status-blind on that path.
    it('normalises a numeric eventSeq before comparing', () => {
      expect(isPendingEventSyncRow(rowWith({ componentId: '', eventSeq: 0 as unknown as string }))).toBe(true);
      expect(isPendingEventSyncRow(rowWith({ componentId: '', eventSeq: 42 as unknown as string }))).toBe(false);
    });
  });

  // R2 read path: `FlowRunVertexResultDTO.loopIterationPath` is OPTIONAL in
  // shared-dto (so svc kept compiling before this mapping existed), which means
  // the COMPILER cannot catch a dropped mapping — these tests are the only
  // thing standing between a silent regression and web losing its ability to
  // tell nested-loop iterations apart. Do not delete them if the field is ever
  // made required; make them redundant instead.
  describe('loopIterationPath', () => {
    const rowWith = (loopIterationPath: string | null): FlowRunVertexResult =>
      ({
        flowRunVertexResultId: 'rv',
        organizationId: 'org',
        flowRunId: 'r',
        vertexId: 'v',
        componentId: 'a.b',
        status: VertexResultStatusENUM.BUILT,
        startedAt: null,
        finishedAt: null,
        eventSeq: '1',
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        iterationIndex: 1,
        loopIterationPath,
      }) as unknown as FlowRunVertexResult;

    it('serves a nested path verbatim', () => {
      expect(toDTO(rowWith('2.0.7')).loopIterationPath).toBe('2.0.7');
    });

    it('serves null for a non-loop vertex (and for rows predating the column)', () => {
      expect(toDTO(rowWith(null)).loopIterationPath).toBeNull();
    });

    it('distinguishes two rows that share an iterationIndex — the whole point of the field', () => {
      const a = toDTO(rowWith('0.1'));
      const b = toDTO(rowWith('1.1'));
      expect(a.iterationIndex).toBe(b.iterationIndex);
      expect(a.loopIterationPath).not.toBe(b.loopIterationPath);
    });
  });

  // SEC-B-01 (security review, Flux B Task 21): the actual-served
  // provider/model of a KF-tier vertex must reach org users ONLY through the
  // TIER_MODEL_DISCLOSE-gated served-models endpoint — never this general
  // vertex-results DTO.
  function baseRow(overrides: Partial<FlowRunVertexResult> = {}): FlowRunVertexResult {
    return {
      flowRunVertexResultId: 'rv',
      organizationId: 'org',
      flowRunId: 'r',
      vertexId: 'v',
      componentId: 'kineticflux.llm',
      vendor: null,
      status: VertexResultStatusENUM.BUILT,
      startedAt: new Date('2026-01-01T00:00:00.000Z'),
      finishedAt: new Date('2026-01-01T00:00:01.000Z'),
      durationMs: 1000,
      inputSummary: null,
      outputSummary: null,
      error: null,
      skipReason: null,
      reusedFromRunId: null,
      eventSeq: '1',
      createdAt: new Date('2026-01-01T00:00:00.500Z'),
      modelSlug: 'claude-sonnet-4-6',
      providerSlug: 'anthropic',
      ...overrides,
    } as unknown as FlowRunVertexResult;
  }

  it('SEC-B-01: masks modelSlug/providerSlug to null when providerSource is KF_TIER', () => {
    const dto = toDTO(baseRow({ providerSource: 'KF_TIER' }));
    expect(dto.modelSlug).toBeNull();
    expect(dto.providerSlug).toBeNull();
  });

  it('SEC-B-01: leaves modelSlug/providerSlug unmasked when providerSource is BYO', () => {
    const dto = toDTO(baseRow({ providerSource: 'BYO' }));
    expect(dto.modelSlug).toBe('claude-sonnet-4-6');
    expect(dto.providerSlug).toBe('anthropic');
  });

  it('SEC-B-01: treats a null providerSource (legacy row predating the column, or a multi-model aggregate) as unmasked/BYO', () => {
    const dto = toDTO(baseRow({ providerSource: null }));
    expect(dto.modelSlug).toBe('claude-sonnet-4-6');
    expect(dto.providerSlug).toBe('anthropic');
  });
});
