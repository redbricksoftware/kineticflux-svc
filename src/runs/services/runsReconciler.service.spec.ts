import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, FlowRunVertexResult, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { RunsCancelService } from './runsCancel.service.js';
import { ORPHANED_VERTEX_ID_SUBQUERY, RunsReconcilerService, WORKER_INTERRUPTED_VERTEX_ERROR } from './runsReconciler.service.js';

describe('RunsReconcilerService', () => {
  let service: RunsReconcilerService;
  let runsRepo: { update: jest.Mock; manager: { query: jest.Mock<Promise<unknown[]>, [string, unknown[]?]> } };
  const redis = { publish: jest.fn() };
  const runsCancel = { announceCancelled: jest.fn() };
  let vertexResultsRepo: { createQueryBuilder: jest.Mock };
  // Chainable UPDATE builder the vertex sweep drives.
  let vertexUpdateBuilder: {
    update: jest.Mock;
    // `set`/`comment` call args are read back below; typing them `unknown`
    // (rather than the implicit `any`) keeps the read-back assertions honest.
    set: jest.Mock<unknown, [unknown]>;
    where: jest.Mock;
    comment: jest.Mock<unknown, [unknown]>;
    execute: jest.Mock;
  };
  let leaderLock: { acquire: jest.Mock; release: jest.Mock };

  function buildModule() {
    runsRepo = { update: jest.fn().mockResolvedValue({ affected: 1 }), manager: { query: jest.fn<Promise<unknown[]>, [string, unknown[]?]>().mockResolvedValue([]) } };
    runsCancel.announceCancelled.mockReset().mockResolvedValue(undefined);
    // Vertex sweep drives a chainable QueryBuilder UPDATE; every builder method
    // returns `this`, and `execute()` resolves an UpdateResult. Default to
    // `affected: 0` (no orphans) so the RUNNING/QUEUED specs that indirectly hit
    // onApplicationBootstrap don't loop.
    vertexUpdateBuilder = {
      update: jest.fn(),
      set: jest.fn<unknown, [unknown]>(),
      where: jest.fn(),
      comment: jest.fn<unknown, [unknown]>(),
      execute: jest.fn().mockResolvedValue({ affected: 0 }),
    };
    vertexUpdateBuilder.update.mockReturnValue(vertexUpdateBuilder);
    vertexUpdateBuilder.set.mockReturnValue(vertexUpdateBuilder);
    vertexUpdateBuilder.where.mockReturnValue(vertexUpdateBuilder);
    vertexUpdateBuilder.comment.mockReturnValue(vertexUpdateBuilder);
    vertexResultsRepo = { createQueryBuilder: jest.fn().mockReturnValue(vertexUpdateBuilder) };
    leaderLock = { acquire: jest.fn().mockResolvedValue(true), release: jest.fn().mockResolvedValue(undefined) };

    return Test.createTestingModule({
      providers: [
        RunsReconcilerService,
        { provide: getRepositoryToken(FlowRun), useValue: runsRepo },
        { provide: getRepositoryToken(FlowRunVertexResult), useValue: vertexResultsRepo },
        { provide: SHARED_REDIS_CLIENT, useValue: redis },
        ShutdownCoordinator,
        { provide: RedisLeaderLockService, useValue: leaderLock },
        { provide: RunsCancelService, useValue: runsCancel },
      ],
    }).compile();
  }

  beforeEach(async () => {
    redis.publish.mockReset().mockResolvedValue(0);
    const moduleRef: TestingModule = await buildModule();
    service = moduleRef.get(RunsReconcilerService);
  });

  /** svc-920-02: only the runner's reaper knows whether a lost run may be repeated, and which attempt it is. */
  it('never ends a RUNNING run at boot: every write to flow_runs is for those that wait', async () => {
    await service.onApplicationBootstrap();
    await service.prepareWaiting();
    const statements = runsRepo.manager.query.mock.calls.map(([sql]) => sql).filter((sql) => sql.includes('flow_runs'));
    expect(statements.length).toBeGreaterThan(1);
    for (const sql of statements) expect(sql).toContain(`r."status" = 'QUEUED'`);
    expect(runsRepo.update).not.toHaveBeenCalled();
  });

  describe('cancelOpenVertexRows (a run whose worker was lost)', () => {
    it('cancels only the BUILDING rows of that run, within its organization', async () => {
      vertexUpdateBuilder.execute.mockResolvedValueOnce({ affected: 2 });

      await service.cancelOpenVertexRows('org-1', 'fr-1');

      expect(vertexUpdateBuilder.execute).toHaveBeenCalledTimes(1);
      expect(vertexUpdateBuilder.set.mock.calls[0][0]).toMatchObject({ status: VertexResultStatusENUM.CANCELLED, error: WORKER_INTERRUPTED_VERTEX_ERROR });
      expect(vertexUpdateBuilder.where).toHaveBeenCalledWith({ organizationId: 'org-1', flowRunId: 'fr-1', status: VertexResultStatusENUM.BUILDING });
    });
  });

  it('onApplicationBootstrap runs the QUEUED and vertex sweeps without throwing', async () => {
    await expect(service.onApplicationBootstrap()).resolves.not.toThrow();

    expect(vertexUpdateBuilder.execute).toHaveBeenCalledTimes(1);
  });

  it('vertex sweep still runs even when a run-level sweep throws (independent try/catch)', async () => {
    runsRepo.manager.query.mockRejectedValue(new Error('db away'));

    await expect(service.onApplicationBootstrap()).resolves.not.toThrow();

    expect(vertexUpdateBuilder.execute).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // reconcileOrphanedVertexRows
  // ---------------------------------------------------------------------------

  describe('reconcileOrphanedVertexRows', () => {
    it('cancels orphaned rows with the WORKER_INTERRUPTED payload and returns the affected count', async () => {
      // One short batch (< BATCH_SIZE affected) → single UPDATE, then stop.
      vertexUpdateBuilder.execute.mockResolvedValueOnce({ affected: 2 });

      const result = await service.reconcileOrphanedVertexRows();

      expect(vertexUpdateBuilder.execute).toHaveBeenCalledTimes(1);

      // SET payload: CANCELLED + WORKER_INTERRUPTED error, finishedAt COALESCE,
      // updatedAt NOW() (both as raw-SQL function forms). durationMs never set.
      const setArg = vertexUpdateBuilder.set.mock.calls[0][0] as Record<string, unknown>;
      expect(setArg.status).toBe(VertexResultStatusENUM.CANCELLED);
      expect(setArg.error).toEqual(WORKER_INTERRUPTED_VERTEX_ERROR);
      expect(typeof setArg.finishedAt).toBe('function');
      expect((setArg.finishedAt as () => string)()).toContain('COALESCE');
      expect(typeof setArg.updatedAt).toBe('function');
      expect(setArg).not.toHaveProperty('durationMs');

      // WHERE uses the shared orphan-selecting subquery with a bounded LIMIT.
      const [whereSql, whereParams] = vertexUpdateBuilder.where.mock.calls[0] as [string, { limit: number }];
      expect(whereSql).toBe(ORPHANED_VERTEX_ID_SUBQUERY);
      expect(typeof whereParams.limit).toBe('number');

      // @cross-org marker opts the flow_runs JOIN out of the missing-org-filter guard.
      expect(vertexUpdateBuilder.comment.mock.calls[0][0]).toContain('@cross-org:');

      expect(result).toEqual({ cancelledCount: 2 });
    });

    it('the WORKER_INTERRUPTED payload and shared subquery match the documented contract', () => {
      expect(WORKER_INTERRUPTED_VERTEX_ERROR).toEqual({
        code: 'WORKER_INTERRUPTED',
        message: 'Worker was interrupted before this step reported a result',
        errorType: 'EngineError',
        retryable: false,
        userMessage: null,
      });
      // Orphan predicate: BUILDING vertices whose parent run is terminal.
      expect(ORPHANED_VERTEX_ID_SUBQUERY).toContain('vv."status" = \'BUILDING\'');
      expect(ORPHANED_VERTEX_ID_SUBQUERY).toContain('JOIN "flow_runs"');
      expect(ORPHANED_VERTEX_ID_SUBQUERY).toContain("'SUCCEEDED', 'FAILED', 'CANCELLED', 'TIMED_OUT'");
      expect(ORPHANED_VERTEX_ID_SUBQUERY).toContain('LIMIT :limit');
      expect(ORPHANED_VERTEX_ID_SUBQUERY).not.toContain('durationMs');
    });

    it('loops across multiple full batches until a short batch drains the backlog', async () => {
      // Derive the batch size from the sweep's own LIMIT param (no hardcoded 1000)
      // via one throwaway call, so the test tracks the constant if it changes.
      await service.reconcileOrphanedVertexRows();
      const batchSize = (vertexUpdateBuilder.where.mock.calls[0] as [string, { limit: number }])[1].limit;
      vertexUpdateBuilder.execute.mockReset();

      // First batch fills the LIMIT (loop continues), second is short (loop ends).
      vertexUpdateBuilder.execute.mockResolvedValueOnce({ affected: batchSize }).mockResolvedValueOnce({ affected: 1 });

      const result = await service.reconcileOrphanedVertexRows();

      expect(vertexUpdateBuilder.execute).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ cancelledCount: batchSize + 1 });
    });

    it('returns zero and runs exactly one UPDATE when there are no orphaned rows', async () => {
      vertexUpdateBuilder.execute.mockResolvedValueOnce({ affected: 0 });

      const result = await service.reconcileOrphanedVertexRows();

      expect(vertexUpdateBuilder.execute).toHaveBeenCalledTimes(1);
      expect(result).toEqual({ cancelledCount: 0 });
    });
  });

  describe('sweepRunsOfDeletedFlows (periodic)', () => {
    it('cancels the waiting runs of deleted flows, on the primary (svc-924-01)', async () => {
      runsRepo.manager.query.mockResolvedValueOnce([{ flowRunId: 'fr-1', organizationId: 'org-1', flowId: 'flow-1', flowName: 'Gone' }]);
      await expect(service.cancelRunsOfDeletedFlows()).resolves.toEqual({ cancelledCount: 1 });
      expect(runsRepo.manager.query).toHaveBeenCalledWith(expect.stringContaining(`f."deletedDate" IS NOT NULL AND r."status" = 'QUEUED'`), []);
    });

    it('then tells of the cancelled runs of deleted flows, also when the sweep failed, but not at boot', async () => {
      await service.onApplicationBootstrap();
      expect(runsCancel.announceCancelled).not.toHaveBeenCalled();
      runsRepo.manager.query.mockRejectedValueOnce(new Error('db away'));
      await service.sweepRunsOfDeletedFlows();
      expect(runsCancel.announceCancelled).toHaveBeenCalledTimes(1);
      expect(leaderLock.release).toHaveBeenCalled();
    });

    it.each([
      ['another pod holds the lock', () => Promise.resolve(false)],
      ['Redis is down', () => Promise.reject(new Error('ECONNREFUSED'))],
    ])('does nothing when %s', async (_why, acquire) => {
      leaderLock.acquire.mockImplementation(acquire);
      await service.sweepRunsOfDeletedFlows();
      expect(runsRepo.manager.query).not.toHaveBeenCalled();
    });
  });

  // What it does to the runs: waitingRuns.int-spec.ts, with a real Postgres.
  describe('prepareWaiting', () => {
    it('does not hold up the boot, not even when the database does not answer', async () => {
      let answer: (rows: unknown[]) => void = () => undefined;
      runsRepo.manager.query.mockImplementation((sql) => (sql.includes('step_sets') ? new Promise((resolve) => (answer = resolve)) : Promise.resolve([])));
      await service.onApplicationBootstrap();
      const pass = service.prepareWaiting();
      expect(runsRepo.manager.query.mock.calls.filter(([sql]) => sql.includes('step_sets'))).toHaveLength(1); // the one of the boot goes on
      answer([]);
      await pass;
    });

    it('wakes the workers of the tiers it has changed, and says nothing when there is no run to prepare', async () => {
      await service.prepareWaiting();
      expect(redis.publish).not.toHaveBeenCalled();
      const run = { flowRunId: 'fr-1', organizationId: 'org-1', priorityTier: 'LOW', targetVertexId: null, enqueueNonce: null, stepSetId: null, flowSnapshot: { nodes: [], edges: [] } };
      runsRepo.manager.query.mockImplementation((sql) => Promise.resolve(sql.includes('"step_set"') ? [{ id: 'set-1' }] : sql.includes('LIMIT') ? [run] : sql.includes('WITH changed') ? [{}] : []));
      await service.prepareWaiting();
      expect(redis.publish.mock.calls).toEqual([['kf:run-wake', 'LOW']]);
    });

    it('leaves it to another pod that has the lock, and goes on when Redis is down', async () => {
      leaderLock.acquire.mockResolvedValueOnce(false);
      await service.prepareWaiting();
      expect(runsRepo.manager.query).not.toHaveBeenCalled();
      leaderLock.acquire.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      leaderLock.release.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await service.prepareWaiting();
      expect(runsRepo.manager.query).toHaveBeenCalled();
    });

    it('does not throw when the database is away, and goes on at the next call', async () => {
      runsRepo.manager.query.mockRejectedValueOnce(new Error('connection lost'));
      await service.prepareWaiting();
      await service.prepareWaiting();
      expect(leaderLock.acquire).toHaveBeenCalledTimes(2);
    });
  });
});
