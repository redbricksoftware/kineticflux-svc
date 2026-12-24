import { NotFoundException } from '@nestjs/common';
import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { PlatformRunsService } from './platformRuns.service.js';

// Chainable QB mock that covers the methods used by getRunDetail.
interface DetailQbMock {
  withDeleted: jest.Mock;
  innerJoin: jest.Mock;
  select: jest.Mock;
  addSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  getRawOne: jest.Mock;
}

describe('PlatformRunsService.getRunDetail', () => {
  let svc: PlatformRunsService;
  let runs: jest.Mocked<Pick<Repository<FlowRun>, 'createQueryBuilder'>>;

  function makeQb(rawRow: unknown): DetailQbMock {
    return {
      withDeleted: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue(rawRow),
    };
  }

  function asQb(qb: DetailQbMock): ReturnType<Repository<FlowRun>['createQueryBuilder']> {
    return qb as unknown as ReturnType<Repository<FlowRun>['createQueryBuilder']>;
  }

  beforeEach(() => {
    runs = { createQueryBuilder: jest.fn() };
    svc = new PlatformRunsService(runs as unknown as Repository<FlowRun>);
  });

  it('returns full DTO for a found run', async () => {
    const raw = {
      flowRunId: 'run-uuid-1',
      organizationId: 'org-uuid-1',
      organizationName: 'Acme Corp',
      externalOrgId: 'ACME-001',
      flowId: 'flow-uuid-1',
      flowName: 'My Flow',
      flowVersionId: 'ver-uuid-1',
      status: RunStatusENUM.SUCCEEDED,
      triggeredBy: RunTriggerENUM.API,
      enqueuedAt: new Date('2026-06-06T10:00:00Z'),
      startedAt: new Date('2026-06-06T10:00:01Z'),
      finishedAt: new Date('2026-06-06T10:00:05Z'),
      attempt: 1,
      maxRetries: 3,
      totalCostMicros: '1234',
      unpricedCallCount: 2,
      error: null,
    };
    const qb = makeQb(raw);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));

    const result = await svc.getRunDetail('run-uuid-1');

    expect(qb.where).toHaveBeenCalledWith('r.flowRunId = :flowRunId', { flowRunId: 'run-uuid-1' });
    expect(result).toMatchObject({
      flowRunId: 'run-uuid-1',
      organizationId: 'org-uuid-1',
      organizationName: 'Acme Corp',
      externalOrgId: 'ACME-001',
      flowId: 'flow-uuid-1',
      flowName: 'My Flow',
      flowVersionId: 'ver-uuid-1',
      status: RunStatusENUM.SUCCEEDED,
      triggeredBy: RunTriggerENUM.API,
      enqueuedAt: '2026-06-06T10:00:00.000Z',
      startedAt: '2026-06-06T10:00:01.000Z',
      finishedAt: '2026-06-06T10:00:05.000Z',
      attempt: 1,
      maxRetries: 3,
      totalCostMicros: '1234',
      unpricedCallCount: 2,
      error: null,
    });
  });

  it('throws NotFoundException when run is not found', async () => {
    const qb = makeQb(undefined);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));

    await expect(svc.getRunDetail('missing-uuid')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('maps null externalOrgId to null', async () => {
    const raw = {
      flowRunId: 'r2',
      organizationId: 'o1',
      organizationName: 'Org',
      externalOrgId: null,
      flowId: 'f1',
      flowName: 'F',
      flowVersionId: null,
      status: RunStatusENUM.FAILED,
      triggeredBy: RunTriggerENUM.WEBHOOK,
      enqueuedAt: new Date('2026-06-06T09:00:00Z'),
      startedAt: new Date('2026-06-06T09:00:01Z'),
      finishedAt: new Date('2026-06-06T09:00:10Z'),
      attempt: 2,
      maxRetries: 3,
      totalCostMicros: '0',
      unpricedCallCount: 2,
      error: { type: 'TimeoutError', message: 'timed out' },
    };
    const qb = makeQb(raw);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));

    const result = await svc.getRunDetail('r2');

    expect(result.externalOrgId).toBeNull();
    expect(result.flowVersionId).toBeNull();
    expect(result.error).toEqual({ type: 'TimeoutError', message: 'timed out' });
  });

  it('maps null startedAt/finishedAt to null', async () => {
    const raw = {
      flowRunId: 'r3',
      organizationId: 'o1',
      organizationName: 'Org',
      externalOrgId: null,
      flowId: 'f1',
      flowName: 'F',
      flowVersionId: null,
      status: RunStatusENUM.QUEUED,
      triggeredBy: RunTriggerENUM.MANUAL_UI,
      enqueuedAt: new Date('2026-06-06T11:00:00Z'),
      startedAt: null,
      finishedAt: null,
      attempt: 1,
      maxRetries: 3,
      totalCostMicros: '0',
      unpricedCallCount: 2,
      error: null,
    };
    const qb = makeQb(raw);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));

    const result = await svc.getRunDetail('r3');

    expect(result.startedAt).toBeNull();
    expect(result.finishedAt).toBeNull();
  });

  it('selects the run by flowRunId predicate (query builder receives correct param)', async () => {
    const raw = {
      flowRunId: 'target-run',
      organizationId: 'o1',
      organizationName: 'O',
      externalOrgId: null,
      flowId: 'f1',
      flowName: 'F',
      flowVersionId: null,
      status: RunStatusENUM.RUNNING,
      triggeredBy: RunTriggerENUM.API,
      enqueuedAt: new Date('2026-06-06T12:00:00Z'),
      startedAt: new Date('2026-06-06T12:00:01Z'),
      finishedAt: null,
      attempt: 1,
      maxRetries: 1,
      totalCostMicros: '500',
      unpricedCallCount: 2,
      error: null,
    };
    const qb = makeQb(raw);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));

    await svc.getRunDetail('target-run');

    // Confirm the QB was parameterized with the correct flowRunId — not hardcoded.
    expect(qb.where).toHaveBeenCalledWith(expect.stringContaining('flowRunId'), { flowRunId: 'target-run' });
  });
});
