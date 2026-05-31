import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { PlatformRunsService } from './platformRuns.service.js';

// Local type for the chainable QB mock used by PlatformRunsService.listFailedRuns.
interface RunsQbMock {
  innerJoin: jest.Mock;
  select: jest.Mock;
  addSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  orderBy: jest.Mock;
  limit: jest.Mock;
  getRawMany: jest.Mock;
}

describe('PlatformRunsService', () => {
  let svc: PlatformRunsService;
  let runs: jest.Mocked<Pick<Repository<FlowRun>, 'createQueryBuilder'>>;

  function makeQb(rawRows: unknown[]): RunsQbMock {
    return {
      innerJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue(rawRows),
    };
  }

  // P2: cast the QB mock to SelectQueryBuilder at the mock-return boundary
  function asQb(qb: RunsQbMock): ReturnType<Repository<FlowRun>['createQueryBuilder']> {
    return qb as unknown as ReturnType<Repository<FlowRun>['createQueryBuilder']>;
  }

  beforeEach(() => {
    runs = { createQueryBuilder: jest.fn() };
    // P1: cast Pick mock to full Repository at the constructor seam
    svc = new PlatformRunsService(runs as unknown as Repository<FlowRun>);
  });

  it('returns failed runs across orgs, includes externalOrgId, default 24h', async () => {
    const rows = [
      {
        flowRunId: 'r1',
        organizationId: 'o1',
        organizationName: 'Acme',
        externalOrgId: 'ACME-001',
        flowId: 'f1',
        flowName: 'Flow1',
        status: 'FAILED',
        startedAt: new Date('2026-05-17T09:00:00Z'),
        finishedAt: new Date('2026-05-17T09:01:00Z'),
      },
    ];
    const qb = makeQb(rows);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));

    const result = await svc.listFailedRuns({ limit: 20, cursor: null, window: '24h' });

    expect(qb.where).toHaveBeenCalledWith(`r.status = 'FAILED'`);
    expect(qb.limit).toHaveBeenCalledWith(21);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].externalOrgId).toBe('ACME-001');
    expect(result.items[0].startedAt).toBe(rows[0].startedAt.toISOString());
    expect(result.nextCursor).toBeNull();
  });

  it('applies cursor', async () => {
    const qb = makeQb([]);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));
    await svc.listFailedRuns({ limit: 20, cursor: '2026-05-17T08:00:00Z', window: '7d' });
    const calls = (qb.andWhere.mock.calls as unknown[][]).map((c) => c.join(' '));
    expect(calls.some((c) => c.includes('startedAt'))).toBe(true);
  });

  it('applies organizationId filter', async () => {
    const qb = makeQb([]);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));
    await svc.listFailedRuns({ limit: 20, cursor: null, window: '24h', organizationId: 'o9' });
    const calls = (qb.andWhere.mock.calls as unknown[][]).map((c) => JSON.stringify(c));
    expect(calls.some((c) => c.includes('organizationId') && c.includes('o9'))).toBe(true);
  });

  it('surfaces error.message from FlowRun.error jsonb', async () => {
    const rows = [
      {
        flowRunId: 'r2',
        organizationId: 'o1',
        organizationName: 'Acme',
        externalOrgId: null,
        flowId: 'f1',
        flowName: 'Flow1',
        status: 'FAILED',
        startedAt: new Date('2026-05-17T10:00:00Z'),
        finishedAt: null,
        error: { type: 'TimeoutError', message: 'boom' },
      },
    ];
    const qb = makeQb(rows);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));

    const result = await svc.listFailedRuns({ limit: 20, cursor: null, window: '24h' });

    expect(result.items[0].error).toEqual({ type: 'TimeoutError', message: 'boom' });
    expect(result.items[0].error!.message).toBe('boom');
  });

  it('maps null error to null on row', async () => {
    const rows = [
      {
        flowRunId: 'r3',
        organizationId: 'o1',
        organizationName: 'Acme',
        externalOrgId: null,
        flowId: 'f1',
        flowName: 'Flow1',
        status: 'FAILED',
        startedAt: new Date('2026-05-17T10:00:00Z'),
        finishedAt: null,
        error: null,
      },
    ];
    const qb = makeQb(rows);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));

    const result = await svc.listFailedRuns({ limit: 20, cursor: null, window: '24h' });

    expect(result.items[0].error).toBeNull();
  });

  it('hasMore + nextCursor set when result count exceeds limit', async () => {
    const rows = Array.from({ length: 21 }, (_, i) => ({
      flowRunId: `r${i}`,
      organizationId: 'o',
      organizationName: 'N',
      externalOrgId: null,
      flowId: 'f',
      flowName: 'F',
      status: 'FAILED',
      startedAt: new Date(2026, 4, 17, 10, 0, 0, i),
      finishedAt: null,
    }));
    const qb = makeQb(rows);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));
    const result = await svc.listFailedRuns({ limit: 20, cursor: null, window: '24h' });
    expect(result.items).toHaveLength(20);
    expect(result.nextCursor).toBe(rows[19].startedAt.toISOString());
  });
});
