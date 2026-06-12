import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM, RunTriggerENUM, RunPriorityTierENUM } from '@kineticflux/shared-dto';
import type { Repository, UpdateResult } from 'typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { RunsReconcilerService } from './runsReconciler.service.js';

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
  let runsRepo: jest.Mocked<Pick<Repository<FlowRun>, 'update'>>;
  let queryBuilder: {
    comment: jest.Mock;
    select: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    getMany: jest.Mock;
  };
  let defaultQueue: { add: jest.Mock };
  let highQueue: { add: jest.Mock };
  let lowQueue: { add: jest.Mock };
  const events = { emit: jest.fn(), sendMessage: jest.fn() };

  function buildModule() {
    // Build a chainable query builder mock that always returns `this` for
    // the builder methods and resolves `getMany`.
    queryBuilder = {
      comment: jest.fn(),
      select: jest.fn(),
      where: jest.fn(),
      andWhere: jest.fn(),
      getMany: jest.fn(),
    };
    // Every builder method returns `this` so chaining works.
    queryBuilder.comment.mockReturnValue(queryBuilder);
    queryBuilder.select.mockReturnValue(queryBuilder);
    queryBuilder.where.mockReturnValue(queryBuilder);
    queryBuilder.andWhere.mockReturnValue(queryBuilder);

    const runsReadRepo = {
      createQueryBuilder: jest.fn().mockReturnValue(queryBuilder),
    };

    runsRepo = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
    defaultQueue = { add: jest.fn().mockResolvedValue(undefined) };
    highQueue = { add: jest.fn().mockResolvedValue(undefined) };
    lowQueue = { add: jest.fn().mockResolvedValue(undefined) };

    return Test.createTestingModule({
      providers: [
        RunsReconcilerService,
        { provide: getRepositoryToken(FlowRun), useValue: runsRepo },
        { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo },
        { provide: KFEventEmitterV2, useValue: events },
        { provide: getQueueToken('runs-default'), useValue: defaultQueue },
        { provide: getQueueToken('runs-high'), useValue: highQueue },
        { provide: getQueueToken('runs-low'), useValue: lowQueue },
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

  it('onApplicationBootstrap calls reconcileStaleRunningRuns without throwing', async () => {
    // reconcileStaleRunningRuns call
    queryBuilder.getMany.mockResolvedValueOnce([]);
    // reconcileStaleQueuedRuns call
    queryBuilder.getMany.mockResolvedValueOnce([]);

    await expect(service.onApplicationBootstrap()).resolves.not.toThrow();
  });

  // ---------------------------------------------------------------------------
  // reconcileStaleQueuedRuns
  // ---------------------------------------------------------------------------

  describe('reconcileStaleQueuedRuns', () => {
    it('re-enqueues stale QUEUED runs on the default queue and returns reEnqueuedCount', async () => {
      const staleRun = makeQueuedRun();
      queryBuilder.getMany.mockResolvedValueOnce([staleRun]);

      const result = await service.reconcileStaleQueuedRuns();

      expect(defaultQueue.add).toHaveBeenCalledWith('run', { flowRunId: staleRun.flowRunId, enqueueNonce: staleRun.enqueueNonce }, expect.objectContaining({ jobId: staleRun.flowRunId }));
      expect(runsRepo.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(result).toEqual({ reEnqueuedCount: 1, failedCount: 0 });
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

    it('marks FAILED and emits run.failed when queue.add throws (queue unreachable)', async () => {
      const staleRun = makeQueuedRun();
      queryBuilder.getMany.mockResolvedValueOnce([staleRun]);
      defaultQueue.add.mockRejectedValueOnce(new Error('Redis ECONNREFUSED'));
      runsRepo.update.mockResolvedValueOnce({ affected: 1 } as unknown as UpdateResult);

      const result = await service.reconcileStaleQueuedRuns();

      expect(runsRepo.update).toHaveBeenCalledWith({ flowRunId: staleRun.flowRunId, organizationId: staleRun.organizationId, status: RunStatusENUM.QUEUED }, expect.objectContaining({ status: RunStatusENUM.FAILED }));
      expect(events.emit).toHaveBeenCalledWith(
        'run.failed',
        expect.objectContaining({
          flowRunId: staleRun.flowRunId,
          status: RunStatusENUM.FAILED,
        }),
      );
      expect(result).toEqual({ reEnqueuedCount: 0, failedCount: 1 });
    });

    it('does NOT emit run.failed when update.affected === 0 (worker advanced row between our read and write)', async () => {
      const staleRun = makeQueuedRun();
      queryBuilder.getMany.mockResolvedValueOnce([staleRun]);
      defaultQueue.add.mockRejectedValueOnce(new Error('timeout'));
      // Worker advanced the row to terminal between our read and this update
      runsRepo.update.mockResolvedValueOnce({ affected: 0 } as unknown as UpdateResult);

      const result = await service.reconcileStaleQueuedRuns();

      expect(events.emit).not.toHaveBeenCalled();
      expect(result).toEqual({ reEnqueuedCount: 0, failedCount: 0 });
    });

    it('returns zero counts and skips all work when no stale QUEUED runs found', async () => {
      queryBuilder.getMany.mockResolvedValueOnce([]);

      const result = await service.reconcileStaleQueuedRuns();

      expect(defaultQueue.add).not.toHaveBeenCalled();
      expect(runsRepo.update).not.toHaveBeenCalled();
      expect(result).toEqual({ reEnqueuedCount: 0, failedCount: 0 });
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
      expect(result).toEqual({ reEnqueuedCount: 2, failedCount: 0 });
    });
  });
});
