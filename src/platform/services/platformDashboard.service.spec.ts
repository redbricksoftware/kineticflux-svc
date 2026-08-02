import { Repository, SelectQueryBuilder } from 'typeorm';
import { FlowRun, Organization } from '@kineticflux/shared-dto';
import { PlatformDashboardService } from './platformDashboard.service.js';

// A chainable SelectQueryBuilder mock that keeps each method as a jest.Mock so
// `.mock.calls` is readable. Cast to SelectQueryBuilder<FlowRun> at the call site.
interface MockQb {
  innerJoin: jest.Mock;
  select: jest.Mock;
  addSelect: jest.Mock<unknown, [string, string?]>;
  where: jest.Mock;
  andWhere: jest.Mock;
  groupBy: jest.Mock;
  addGroupBy: jest.Mock;
  orderBy: jest.Mock;
  limit: jest.Mock;
  getRawOne: jest.Mock;
  getRawMany: jest.Mock;
}

describe('PlatformDashboardService', () => {
  let svc: PlatformDashboardService;
  let runs: jest.Mocked<Pick<Repository<FlowRun>, 'createQueryBuilder'>>;
  let orgs: jest.Mocked<Pick<Repository<Organization>, 'count' | 'createQueryBuilder'>>;

  function makeQbReturning(rawOne: unknown, rawMany: unknown[] = []): MockQb {
    return {
      innerJoin: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      addSelect: (jest.fn() as jest.Mock<unknown, [string, string?]>).mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      addGroupBy: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getRawOne: jest.fn().mockResolvedValue(rawOne),
      getRawMany: jest.fn().mockResolvedValue(rawMany),
    };
  }

  const asQb = (qb: MockQb): SelectQueryBuilder<FlowRun> => qb as unknown as SelectQueryBuilder<FlowRun>;

  beforeEach(() => {
    runs = { createQueryBuilder: jest.fn() };
    orgs = { count: jest.fn().mockResolvedValue(42), createQueryBuilder: jest.fn() };
    svc = new PlatformDashboardService(runs as unknown as Repository<FlowRun>, orgs as unknown as Repository<Organization>);
  });

  it('returns aggregate KPIs + top-org breakdown for the 24h window', async () => {
    const kpiQb = makeQbReturning({ runsTotal: 100, runsFailed: 5, activeOrgs: 3, runP95Ms: 250 });
    const bucketQb = makeQbReturning(null, [{ at: new Date('2026-05-17T00:00:00Z'), success: 50, failure: 2 }]);
    const topOrgsQb = makeQbReturning(null, [{ organizationId: 'o1', name: 'Acme', externalOrgId: 'ACME-001', runsTotal: 60, runsFailed: 3, runP95Ms: 200 }]);
    runs.createQueryBuilder.mockReturnValueOnce(asQb(kpiQb)).mockReturnValueOnce(asQb(bucketQb)).mockReturnValueOnce(asQb(topOrgsQb));

    const result = await svc.getDashboard({ window: '24h' });

    expect(result.kpis.runsTotal).toBe(100);
    expect(result.kpis.runsFailed).toBe(5);
    expect(result.kpis.activeOrgs).toBe(3);
    expect(result.kpis.totalOrgs).toBe(42);
    expect(result.kpis.runP95Ms).toBe(250);
    expect(result.runsOverTime).toHaveLength(1);
    expect(result.runsOverTime[0].success).toBe(50);
    expect(result.topOrgs).toHaveLength(1);
    expect(result.topOrgs[0].externalOrgId).toBe('ACME-001');
  });

  it('top-orgs query SELECTs o.externalOrgId', async () => {
    const kpiQb = makeQbReturning({ runsTotal: 0, runsFailed: 0, activeOrgs: 0, runP95Ms: 0 });
    const bucketQb = makeQbReturning(null, []);
    const topOrgsQb = makeQbReturning(null, []);
    runs.createQueryBuilder.mockReturnValueOnce(asQb(kpiQb)).mockReturnValueOnce(asQb(bucketQb)).mockReturnValueOnce(asQb(topOrgsQb));

    await svc.getDashboard({ window: '24h' });
    // The topOrgs query is the 3rd createQueryBuilder call. Assert addSelect was called with externalOrgId.
    const addSelectCalls = topOrgsQb.addSelect.mock.calls.map((c) => c.join(' '));
    expect(addSelectCalls.some((s) => s.includes('externalOrgId'))).toBe(true);
  });

  // SVC-BUG-214 + SVC-PERF-057
  it('windows on COALESCE(startedAt, enqueuedAt) and adds a direct enqueuedAt bound for partition pruning', async () => {
    const kpiQb = makeQbReturning({ runsTotal: 0, runsFailed: 0, activeOrgs: 0, runP95Ms: 0 });
    const bucketQb = makeQbReturning(null, []);
    const topOrgsQb = makeQbReturning(null, []);
    runs.createQueryBuilder.mockReturnValueOnce(asQb(kpiQb)).mockReturnValueOnce(asQb(bucketQb)).mockReturnValueOnce(asQb(topOrgsQb));

    await svc.getDashboard({ window: '24h' });

    for (const qb of [kpiQb, bucketQb, topOrgsQb]) {
      expect(qb.where).toHaveBeenCalledWith(expect.stringContaining('COALESCE(r.startedAt, r.enqueuedAt)'));
      const andWhereSqls = (qb.andWhere.mock.calls as Array<[string]>).map(([sql]) => sql).filter((sql) => typeof sql === 'string');
      // Direct predicate on the partition-key column (not wrapped in COALESCE) — restores pruning.
      expect(andWhereSqls.some((sql) => sql === `r.enqueuedAt >= NOW() - INTERVAL '24 hours'`)).toBe(true);
    }
    // The bucket query's date_trunc must key off the same NULL-safe expression.
    const bucketSelectCalls = (bucketQb.select.mock.calls as Array<[string]>).map((c) => String(c[0]));
    expect(bucketSelectCalls.some((s) => s.includes('COALESCE(r.startedAt, r.enqueuedAt)'))).toBe(true);
  });

  it('defaults all KPIs to 0 when the aggregate row is missing', async () => {
    const kpiQb = makeQbReturning(undefined);
    const bucketQb = makeQbReturning(null, []);
    const topOrgsQb = makeQbReturning(null, []);
    runs.createQueryBuilder.mockReturnValueOnce(asQb(kpiQb)).mockReturnValueOnce(asQb(bucketQb)).mockReturnValueOnce(asQb(topOrgsQb));

    const result = await svc.getDashboard({ window: '7d' });
    expect(result.kpis.runsTotal).toBe(0);
    expect(result.kpis.runsFailed).toBe(0);
  });
});
