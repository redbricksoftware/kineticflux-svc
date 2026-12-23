import { Repository } from 'typeorm';
import { FlowRun } from '@kineticflux/shared-dto';
import { PlatformRunsService } from './platformRuns.service.js';

// Local type for the chainable QB mock used by PlatformRunsService.listFailedRuns.
interface RunsQbMock {
  withDeleted: jest.Mock;
  innerJoin: jest.Mock;
  select: jest.Mock;
  addSelect: jest.Mock;
  where: jest.Mock;
  andWhere: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  limit: jest.Mock;
  getRawMany: jest.Mock;
}

describe('PlatformRunsService', () => {
  let svc: PlatformRunsService;
  let runs: jest.Mocked<Pick<Repository<FlowRun>, 'createQueryBuilder'>>;

  function makeQb(rawRows: unknown[]): RunsQbMock {
    return {
      withDeleted: jest.fn().mockReturnThis(),
      innerJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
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
    // Both sort columns must be DESC so the `(col1, col2) < (:p1, :p2)` keyset predicate is coherent.
    expect(qb.addOrderBy).toHaveBeenCalledWith('r.flowRunId', 'DESC');
  });

  // SVC-BUG-214 + SVC-PERF-057
  it('windows on COALESCE(startedAt, enqueuedAt) and restores partition pruning via an enqueuedAt bound', async () => {
    const qb = makeQb([]);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));
    await svc.listFailedRuns({ limit: 20, cursor: null, window: '24h' });

    const andWhereSqls = (qb.andWhere.mock.calls as Array<[string]>).map(([sql]) => sql).filter((sql) => typeof sql === 'string');
    expect(andWhereSqls.some((sql) => sql.includes('COALESCE(r.startedAt, r.enqueuedAt)'))).toBe(true);
    // The pruning-restoring predicate is a DIRECT predicate on the partition
    // key column, not wrapped in COALESCE.
    expect(andWhereSqls.some((sql) => sql === `r.enqueuedAt >= NOW() - INTERVAL '24 hours'`)).toBe(true);
    expect(qb.orderBy).toHaveBeenCalledWith('COALESCE(r.startedAt, r.enqueuedAt)', 'DESC');
  });

  // SVC-BUG-214: a run that FAILED before being claimed (stale-QUEUED
  // reconciliation) has startedAt=NULL — must surface with a null startedAt
  // in the DTO, not a bogus epoch date from `new Date(null)`.
  it('includes a run that FAILED before being claimed, with startedAt null (not epoch)', async () => {
    const rows = [
      {
        flowRunId: 'r-preclaim',
        organizationId: 'o1',
        organizationName: 'Acme',
        externalOrgId: null,
        flowId: 'f1',
        flowName: 'Flow1',
        status: 'FAILED',
        startedAt: null,
        finishedAt: new Date('2026-05-17T09:05:00Z'),
        error: null,
        sortAt: new Date('2026-05-17T09:00:00Z'), // COALESCE fallback: enqueuedAt
      },
    ];
    const qb = makeQb(rows);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));

    const result = await svc.listFailedRuns({ limit: 20, cursor: null, window: '24h' });

    expect(result.items).toHaveLength(1);
    expect(result.items[0].startedAt).toBeNull();
    expect(result.items[0].finishedAt).toBe('2026-05-17T09:05:00.000Z');
  });

  it('applies composite (startedAt, flowRunId) cursor when cursor is provided', async () => {
    const qb = makeQb([]);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));
    const cursorPayload = Buffer.from(JSON.stringify({ t: '2026-05-17T08:00:00.000Z', i: 'run-uuid' })).toString('base64url');
    await svc.listFailedRuns({ limit: 20, cursor: cursorPayload, window: '7d' });
    const cursorCalls = (qb.andWhere.mock.calls as Array<[string, Record<string, unknown>]>).filter(([sql]) => typeof sql === 'string' && sql.includes('cAt'));
    expect(cursorCalls.length).toBeGreaterThanOrEqual(1);
    const [sql, params] = cursorCalls[0];
    expect(sql).toContain('startedAt');
    expect(params).toMatchObject({ cAt: '2026-05-17T08:00:00.000Z', cId: 'run-uuid' });
  });

  it('ignores a malformed cursor gracefully (no predicate applied)', async () => {
    const qb = makeQb([]);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));
    await svc.listFailedRuns({ limit: 20, cursor: 'not-valid-base64url', window: '7d' });
    const cursorCalls = (qb.andWhere.mock.calls as Array<[string, unknown]>).filter(([sql]) => typeof sql === 'string' && sql.includes('cAt'));
    expect(cursorCalls).toHaveLength(0);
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

  it('hasMore + composite nextCursor set when result count exceeds limit', async () => {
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
      // sortAt = COALESCE(startedAt, enqueuedAt); every row here has a startedAt.
      sortAt: new Date(2026, 4, 17, 10, 0, 0, i),
    }));
    const qb = makeQb(rows);
    runs.createQueryBuilder.mockReturnValue(asQb(qb));
    const result = await svc.listFailedRuns({ limit: 20, cursor: null, window: '24h' });
    expect(result.items).toHaveLength(20);
    // nextCursor is now a composite (startedAt, flowRunId) base64url cursor.
    expect(result.nextCursor).toBeTruthy();
    const decoded = JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString('utf8')) as Record<string, unknown>;
    expect(decoded).toMatchObject({ t: rows[19].startedAt.toISOString(), i: 'r19' });
  });
});
