import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM, RunTriggerENUM, RunPriorityTierENUM } from '@kineticflux/shared-dto';
import type { Repository, UpdateResult } from 'typeorm';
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

    return Test.createTestingModule({
      providers: [RunsReconcilerService, { provide: getRepositoryToken(FlowRun), useValue: runsRepo }, { provide: getRepositoryToken(FlowRun, 'read'), useValue: runsReadRepo }, { provide: KFEventEmitterV2, useValue: events }],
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
    queryBuilder.getMany.mockResolvedValueOnce([]);

    await service.reconcileStaleRunningRuns();

    expect(queryBuilder.where).toHaveBeenCalledWith('run.status = :status', { status: RunStatusENUM.RUNNING });
    // jest's expect.any(Date) is typed `any`, so capture the call args and
    // narrow them instead of nesting matchers (avoids no-unsafe-assignment).
    const andWhereCall = queryBuilder.andWhere.mock.calls[0] as [string, { threshold: unknown }];
    expect(andWhereCall[0]).toContain('heartbeatAt');
    expect(andWhereCall[1].threshold).toBeInstanceOf(Date);
  });

  it('onApplicationBootstrap calls reconcileStaleRunningRuns without throwing', async () => {
    queryBuilder.getMany.mockResolvedValueOnce([]);

    await expect(service.onApplicationBootstrap()).resolves.not.toThrow();
  });
});
