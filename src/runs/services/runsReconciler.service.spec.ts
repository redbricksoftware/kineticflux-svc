import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, FlowRunVertexResult, RunStatusENUM, RunTriggerENUM, RunPriorityTierENUM, VertexResultStatusENUM } from '@kineticflux/shared-dto';
import type { Repository, UpdateResult } from 'typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { QUEUE_ADD_TIMEOUT_MS } from './runsEnqueue.service.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { RunsCancelService } from './runsCancel.service.js';
import { ORPHANED_VERTEX_ID_SUBQUERY, RunsReconcilerService, WORKER_INTERRUPTED_VERTEX_ERROR } from './runsReconciler.service.js';

function makeRun(overrides: Partial<FlowRun> = {}): FlowRun {
  return {
    flowRunId: 'fr-stale-1',
    organizationId: 'org-1',
    flowId: 'flow-1',
    actorUserId: 'user-1',
    status: RunStatusENUM.RUNNING,
    triggeredBy: RunTriggerENUM.API,
    priorityTier: RunPriorityTierENUM.DEFAULT,
    heartbeatAt: new Date(Date.now() - 10 * 60 * 1000), // 10 minutes ago — stale
    ...overrides,
  } as FlowRun;
}

function makeQueuedRun(overrides: Partial<FlowRun> = {}): FlowRun {
  return {
    flowRunId: 'fr-queued-1',
    organizationId: 'org-1',
    flowId: 'flow-1',
    actorUserId: 'user-1',
    status: RunStatusENUM.QUEUED,
    triggeredBy: RunTriggerENUM.API,
    priorityTier: RunPriorityTierENUM.DEFAULT,
    enqueueNonce: 'nonce-abc',
    enqueuedAt: new Date(Date.now() - 15 * 60 * 1000), // 15 minutes ago — stale QUEUED
    ...overrides,
  } as FlowRun;
}

describe('RunsReconcilerService', () => {
  let service: RunsReconcilerService;
  let runsRepo: jest.Mocked<Pick<Repository<FlowRun>, 'update'>> & { manager: { query: jest.Mock } };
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
  let queryBuilder: {
    comment: jest.Mock;
    select: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    limit: jest.Mock<unknown, [number]>;
    getMany: jest.Mock;
  };
  let defaultQueue: { add: jest.Mock };
  let highQueue: { add: jest.Mock };
  let lowQueue: { add: jest.Mock };
  let leaderLock: { acquire: jest.Mock; release: jest.Mock };
  const events = { emit: jest.fn(), sendMessage: jest.fn() };

  function buildModule() {
    // Build a chainable query builder mock that always returns `this` for
    // the builder methods and resolves `getMany`.
    queryBuilder = {
      comment: jest.fn(),
      select: jest.fn(),
      where: jest.fn(),
      andWhere: jest.fn(),
      orderBy: jest.fn(),
      limit: jest.fn<unknown, [number]>(),
      getMany: jest.fn(),
    };
    // Every builder method returns `this` so chaining works.
    queryBuilder.comment.mockReturnValue(queryBuilder);
    queryBuilder.select.mockReturnValue(queryBuilder);
    queryBuilder.where.mockReturnValue(queryBuilder);
    queryBuilder.andWhere.mockReturnValue(queryBuilder);
    queryBuilder.orderBy.mockReturnValue(queryBuilder);
    queryBuilder.limit.mockReturnValue(queryBuilder);

    const runsReadRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    };

    runsRepo = { update: jest.fn().mockResolvedValue({ affected: 1 }), manager: { query: jest.fn().mockResolvedValue([]) } };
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
    defaultQueue = { add: jest.fn().mockResolvedValue(undefined) };
    highQueue = { add: jest.fn().mockResolvedValue(undefined) };
    lowQueue = { add: jest.fn().mockResolvedValue(undefined) };

    leaderLock = { acquire: jest.fn().mockResolvedValue(true), release: jest.fn().mockResolvedValue(undefined) };

    return Test.createTestingModule({
      providers: [
        RunsReconcilerService,
        { provide: getRepositoryToken(FlowRun), useValue: runsRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo },
        { provide: getRepositoryToken(FlowRunVertexResult), useValue: vertexResultsRepo },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: getQueueToken('runs-default'), useValue: defaultQueue },
        { provide: getQueueToken('runs-high'), useValue: highQueue },
        { provide: getQueueToken('runs-low'), useValue: lowQueue },
        { provide: RedisLeaderLockService, useValue: leaderLock },
        { provide: RunsCancelService, useValue: runsCancel },
      ],
    }).compile();
  }

  beforeEach(async () => {
    events.emit.mockReset();
    events.sendMessage.mockReset();

    const moduleRef: TestingModule = await buildModule();
    service = moduleRef.get(RunsReconcilerService);
  });

  it('marks stale RUNNING runs FAILED and emits run.failed for each', async () => {
    const staleRun = makeRun();
    queryBuilder.getMany.mockResolvedValueOnce([staleRun]);

    const result = await service.reconcileStaleRunningRuns();

    // Should update with org-scoped + status guard
    expect(runsRepo.update).toHaveBeenCalledTimes(1);
    const [where, patch] = runsRepo.update.mock.calls[0];
    expect(where).toEqual({
      flowRunId: staleRun.flowRunId,
      organizationId: staleRun.organizationId,
      status: RunStatusENUM.RUNNING,
    });
    expect(patch.status).toBe(RunStatusENUM.FAILED);
    expect(patch.finishedAt).toBeInstanceOf(Date);
    expect(patch.error).toMatchObject({ type: 'svc_restart' });

    // Should emit run.failed
    expect(events.emit).toHaveBeenCalledWith('run.failed', {
      flowRunId: staleRun.flowRunId,
      flowId: staleRun.flowId,
      organizationId: staleRun.organizationId,
      status: RunStatusENUM.FAILED,
      actorUserId: staleRun.actorUserId ?? null,
    });

    expect(result.reconciledCount).toBe(1);
  });

  it('does NOT touch fresh RUNNING runs (heartbeatAt within threshold)', async () => {
    // Returns no stale runs — fresh runs are excluded at query time
    queryBuilder.getMany.mockResolvedValueOnce([]);

    const result = await service.reconcileStaleRunningRuns();

    expect(runsRepo.update).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
    expect(result.reconciledCount).toBe(0);
  });

  it('reconciles multiple stale runs, emitting run.failed for each', async () => {
    const run1 = makeRun({ flowRunId: 'fr-stale-1', organizationId: 'org-1' });
    const run2 = makeRun({ flowRunId: 'fr-stale-2', organizationId: 'org-2' });
    queryBuilder.getMany.mockResolvedValueOnce([run1, run2]);
    runsRepo.update.mockResolvedValue({ affected: 1 } as unknown as UpdateResult);

    const result = await service.reconcileStaleRunningRuns();

    expect(runsRepo.update).toHaveBeenCalledTimes(2);
    expect(events.emit).toHaveBeenCalledTimes(2);
    expect(events.emit).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowRunId: 'fr-stale-1' }));
    expect(events.emit).toHaveBeenCalledWith('run.failed', expect.objectContaining({ flowRunId: 'fr-stale-2' }));
    expect(result.reconciledCount).toBe(2);
  });

  it('skips emitting when update.affected === 0 (worker wrote terminal between read and write)', async () => {
    const staleRun = makeRun();
    queryBuilder.getMany.mockResolvedValueOnce([staleRun]);
    // Simulate worker advancing the row to terminal before our update
    runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);

    const result = await service.reconcileStaleRunningRuns();

    expect(runsRepo.update).toHaveBeenCalledTimes(1);
    // No event emitted — worker owns the terminal outcome
    expect(events.emit).not.toHaveBeenCalled();
    expect(result.reconciledCount).toBe(0);
  });

  it('query uses cross-org WHERE status=RUNNING AND heartbeatAt < threshold', async () => {
    const beforeCall = Date.now();
    queryBuilder.getMany.mockResolvedValueOnce([]);

    await service.reconcileStaleRunningRuns();

    const afterCall = Date.now();

    expect(queryBuilder.where).toHaveBeenCalledWith('run.status = :status', { status: RunStatusENUM.RUNNING });
    // jest's expect.any(Date) is typed `any`, so capture the call args and
    // narrow them instead of nesting matchers (avoids no-unsafe-assignment).
    const andWhereCall = queryBuilder.andWhere.mock.calls[0] as [string, { threshold: unknown }];
    expect(andWhereCall[0]).toContain('heartbeatAt');
    const threshold = andWhereCall[1].threshold;
    expect(threshold).toBeInstanceOf(Date);
    // svc-32-F6: direction check — threshold must be in the past (i.e. the cut-off
    // is before the call started, not after). An inverted sign would query for runs
    // with heartbeatAt AFTER now, reconciling nothing.
    expect((threshold as Date).getTime()).toBeLessThan(beforeCall);
    // Upper bound: threshold is at most (STALE_RUNNING_THRESHOLD_MS) before the call
    // ended, which is at least 5 minutes in the past.
    expect((threshold as Date).getTime()).toBeLessThan(afterCall - 60_000); // > 1 min in past
  });

  it('onApplicationBootstrap runs the RUNNING, QUEUED, and vertex sweeps without throwing', async () => {
    // reconcileStaleRunningRuns call
    queryBuilder.getMany.mockResolvedValueOnce([]);
    // reconcileStaleQueuedRuns call
    queryBuilder.getMany.mockResolvedValueOnce([]);
    // reconcileOrphanedVertexRows — execute() defaults to { affected: 0 }

    await expect(service.onApplicationBootstrap()).resolves.not.toThrow();

    // Vertex sweep runs LAST (after the run-level sweeps have force-FAILED any
    // heartbeat-stale runs, so those runs are terminal by the time we sweep).
    expect(vertexUpdateBuilder.execute).toHaveBeenCalledTimes(1);
  });

  it('vertex sweep still runs even when a run-level sweep throws (independent try/catch)', async () => {
    // RUNNING discovery throws — must not prevent the vertex sweep from running.
    queryBuilder.getMany.mockRejectedValueOnce(new Error('read replica down'));
    // QUEUED discovery
    queryBuilder.getMany.mockResolvedValueOnce([]);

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

    it('emits no per-row domain events (vertex rows have no lifecycle event)', async () => {
      vertexUpdateBuilder.execute.mockResolvedValueOnce({ affected: 1 });

      await service.reconcileOrphanedVertexRows();

      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // reconcileStaleQueuedRuns
  // ---------------------------------------------------------------------------

  describe('sweepStaleQueuedRuns (periodic)', () => {
    it('re-enqueues stale QUEUED runs', async () => {
      queryBuilder.getMany.mockResolvedValueOnce([makeQueuedRun()]);
      await service.sweepStaleQueuedRuns();
      expect(defaultQueue.add).toHaveBeenCalledTimes(1);
      expect(leaderLock.release).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['another pod holds the lock', () => Promise.resolve(false)],
      ['Redis is down', () => Promise.reject(new Error('ECONNREFUSED'))],
    ])('does nothing when %s', async (_why, acquire) => {
      leaderLock.acquire.mockImplementation(acquire);
      await service.sweepStaleQueuedRuns();
      expect(queryBuilder.getMany).not.toHaveBeenCalled();
    });
  });

  describe('reconcileStaleQueuedRuns', () => {
    it('first cancels the waiting runs of deleted flows, on the primary, so that none is put back (svc-924-01)', async () => {
      const cancelled = [{ flowRunId: 'fr-1', organizationId: 'org-1', flowId: 'flow-1', flowName: 'Gone' }];
      runsRepo.manager.query.mockResolvedValueOnce(cancelled);
      queryBuilder.getMany.mockResolvedValueOnce([]);
      await service.reconcileStaleQueuedRuns();
      expect(runsRepo.manager.query).toHaveBeenCalledWith(expect.stringContaining(`f."deletedDate" IS NOT NULL AND r."status" = 'QUEUED'`), []);
      expect(runsCancel.announceCancelled).toHaveBeenCalledWith(cancelled);
      expect(runsRepo.manager.query.mock.invocationCallOrder[0]).toBeLessThan(queryBuilder.getMany.mock.invocationCallOrder[0]);
    });

    it('re-enqueues stale QUEUED runs on the default queue and returns the count', async () => {
      const staleRun = makeQueuedRun();
      queryBuilder.getMany.mockResolvedValueOnce([staleRun]);

      const result = await service.reconcileStaleQueuedRuns();

      expect(defaultQueue.add).toHaveBeenCalledWith('run', { flowRunId: staleRun.flowRunId, enqueueNonce: staleRun.enqueueNonce }, expect.objectContaining({ jobId: staleRun.flowRunId }));
      expect(runsRepo.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(result).toEqual({ sweptCount: 1 });
    });

    it('routes HIGH-priority runs to the high queue', async () => {
      const highRun = makeQueuedRun({ flowRunId: 'fr-high-1', priorityTier: RunPriorityTierENUM.HIGH });
      queryBuilder.getMany.mockResolvedValueOnce([highRun]);

      await service.reconcileStaleQueuedRuns();

      expect(highQueue.add).toHaveBeenCalledWith('run', expect.any(Object), expect.any(Object));
      expect(defaultQueue.add).not.toHaveBeenCalled();
    });

    it('routes LOW-priority runs to the low queue', async () => {
      const lowRun = makeQueuedRun({ flowRunId: 'fr-low-1', priorityTier: RunPriorityTierENUM.LOW });
      queryBuilder.getMany.mockResolvedValueOnce([lowRun]);

      await service.reconcileStaleQueuedRuns();

      expect(lowQueue.add).toHaveBeenCalledWith('run', expect.any(Object), expect.any(Object));
      expect(defaultQueue.add).not.toHaveBeenCalled();
    });

    it('leaves a rejected run QUEUED and carries on — failing it would destroy work the next sweep recovers', async () => {
      queryBuilder.getMany.mockResolvedValueOnce([makeQueuedRun({ flowRunId: 'fr-q-1' }), makeQueuedRun({ flowRunId: 'fr-q-2' })]);
      defaultQueue.add.mockRejectedValueOnce(new Error('Connection is closed.'));

      const result = await service.reconcileStaleQueuedRuns();

      expect(runsRepo.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(result).toEqual({ sweptCount: 1 });
    });

    it('boot finishes when the queue never answers, after waiting for one add only', async () => {
      jest.useFakeTimers();
      try {
        queryBuilder.getMany
          .mockResolvedValueOnce([]) // RUNNING discovery
          .mockResolvedValueOnce([makeQueuedRun({ flowRunId: 'fr-q-1' }), makeQueuedRun({ flowRunId: 'fr-q-2' })]);
        defaultQueue.add.mockReturnValue(new Promise(() => undefined));
        let booted = false;
        const boot = service.onApplicationBootstrap().then(() => (booted = true));

        await jest.advanceTimersByTimeAsync(QUEUE_ADD_TIMEOUT_MS + 1);

        expect(booted).toBe(true);
        await boot;
        expect(defaultQueue.add).toHaveBeenCalledTimes(1);
        expect(runsRepo.update).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    it('pages through a backlog larger than one page', async () => {
      const id = (n: number): string => `fr-${String(n).padStart(6, '0')}`;
      queryBuilder.getMany.mockImplementationOnce(() => Promise.resolve(Array.from({ length: queryBuilder.limit.mock.calls[0][0] }, (_, n) => makeQueuedRun({ flowRunId: id(n) }))));
      queryBuilder.getMany.mockResolvedValueOnce([makeQueuedRun({ flowRunId: 'fr-last' })]);

      const { sweptCount } = await service.reconcileStaleQueuedRuns();

      const pageSize = queryBuilder.limit.mock.calls[0][0];
      expect(sweptCount).toBe(pageSize + 1);
      expect(queryBuilder.andWhere).toHaveBeenCalledWith('run."flowRunId" > :after', { after: id(pageSize - 1) });
    });

    it('returns zero counts and skips all work when no stale QUEUED runs found', async () => {
      queryBuilder.getMany.mockResolvedValueOnce([]);

      const result = await service.reconcileStaleQueuedRuns();

      expect(defaultQueue.add).not.toHaveBeenCalled();
      expect(runsRepo.update).not.toHaveBeenCalled();
      expect(result).toEqual({ sweptCount: 0 });
    });

    it('query uses cross-org WHERE status=QUEUED AND enqueuedAt < threshold AND executionTargetAgentId IS NULL', async () => {
      const beforeCall = Date.now();
      queryBuilder.getMany.mockResolvedValueOnce([]);

      await service.reconcileStaleQueuedRuns();

      const afterCall = Date.now();

      expect(queryBuilder.where).toHaveBeenCalledWith('run.status = :status', { status: RunStatusENUM.QUEUED });
      // andWhere calls: [0]=enqueuedAt threshold, [1]=executionTargetAgentId IS NULL
      const andWhereCalls = queryBuilder.andWhere.mock.calls as [string, unknown?][];
      const enqueuedAtCall = andWhereCalls.find(([sql]) => sql.includes('enqueuedAt'));
      expect(enqueuedAtCall).toBeDefined();
      const enqueuedThreshold = (enqueuedAtCall as [string, { threshold: unknown }])[1].threshold;
      expect(enqueuedThreshold).toBeInstanceOf(Date);
      // svc-32-F6: direction check — threshold must be in the past. An inverted sign
      // would pass future timestamps, reconciling nothing.
      expect((enqueuedThreshold as Date).getTime()).toBeLessThan(beforeCall);
      expect((enqueuedThreshold as Date).getTime()).toBeLessThan(afterCall - 60_000); // > 1 min in past
      // agent-dispatched runs are excluded — owned by agentDispatcher.sweep
      const agentExcludeCall = andWhereCalls.find(([sql]) => sql.includes('executionTargetAgentId') && sql.includes('IS NULL'));
      expect(agentExcludeCall).toBeDefined();
    });

    it('processes multiple stale QUEUED runs, re-enqueueing each', async () => {
      const run1 = makeQueuedRun({ flowRunId: 'fr-q-1' });
      const run2 = makeQueuedRun({ flowRunId: 'fr-q-2' });
      queryBuilder.getMany.mockResolvedValueOnce([run1, run2]);

      const result = await service.reconcileStaleQueuedRuns();

      expect(defaultQueue.add).toHaveBeenCalledTimes(2);
      expect(result).toEqual({ sweptCount: 2 });
    });
  });
});
