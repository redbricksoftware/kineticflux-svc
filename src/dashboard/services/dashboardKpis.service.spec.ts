import { Flow, FlowRun, TimeRangeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { DashboardKpisService } from './dashboardKpis.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const NOW = new Date('2026-05-09T12:00:00.000Z');

function build(runRows: unknown[][], flowRows: unknown[][] = [[]]) {
  let runCall = 0;
  const runQuery = jest.fn() as jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
  runQuery.mockImplementation(() => {
    const r = runRows[runCall] ?? [];
    runCall += 1;
    return Promise.resolve(r);
  });
  const runsRepo = { query: runQuery };
  let flowCall = 0;
  const flowQuery = jest.fn() as jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
  flowQuery.mockImplementation(() => {
    const r = flowRows[flowCall] ?? [];
    flowCall += 1;
    return Promise.resolve(r);
  });
  const flowsRepo = { query: flowQuery };
  const svc = new DashboardKpisService(runsRepo as unknown as Repository<FlowRun>, flowsRepo as unknown as Repository<Flow>);
  return { svc, runsRepo, flowsRepo };
}

describe('DashboardKpisService', () => {
  it('scopes every query by organizationId and the resolved window', async () => {
    const { svc, runsRepo, flowsRepo } = build(
      [[{ succeeded: '90', failed: '10', ended: '100', total: '100', avg_latency_ms: '500' }], [{ succeeded: '80', failed: '20', ended: '100', total: '100', avg_latency_ms: '600' }]],
      [[{ vendor: 'slack' }, { vendor: 'stripe' }], [{ vendor: 'slack' }]],
    );

    await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);

    // Every query gets ORG as the first param.
    for (const call of runsRepo.query.mock.calls) {
      expect(call[1][0]).toBe(ORG);
    }
    for (const call of flowsRepo.query.mock.calls) {
      expect(call[1][0]).toBe(ORG);
    }
  });

  it('computes deltaPct and deltaDirection vs previous window', async () => {
    const { svc } = build(
      [
        // current window: 100 runs, 10 failed
        [{ succeeded: '90', failed: '10', ended: '100', total: '100', avg_latency_ms: '500' }],
        // previous window: 80 runs, 8 failed
        [{ succeeded: '72', failed: '8', ended: '80', total: '80', avg_latency_ms: '500' }],
      ],
      [[{ vendor: 'slack' }, { vendor: 'stripe' }], [{ vendor: 'slack' }]],
    );

    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);

    expect(out.eventsPerMin.current).toBeCloseTo(100 / (24 * 60), 2);
    expect(out.errorRatePct.current).toBe(10);
    expect(out.errorRatePct.previous).toBe(10);
    expect(out.errorRatePct.deltaDirection).toBe('FLAT');
    expect(out.activeConnectors.current).toBe(2);
    expect(out.activeConnectors.previous).toBe(1);
    expect(out.activeConnectors.deltaDirection).toBe('UP');
    expect(out.activeConnectors.deltaPct).toBe(100);
  });

  it('returns deltaPct=null when previous is zero', async () => {
    const { svc } = build([[{ succeeded: '5', failed: '0', ended: '5', total: '5', avg_latency_ms: '100' }], [{ succeeded: '0', failed: '0', ended: '0', total: '0', avg_latency_ms: null }]], [[], []]);

    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(out.eventsPerMin.deltaPct).toBeNull();
  });

  it('SLA compliance is 100 - errorRatePct in v1', async () => {
    const { svc } = build([[{ succeeded: '95', failed: '5', ended: '100', total: '100', avg_latency_ms: '100' }], [{ succeeded: '95', failed: '5', ended: '100', total: '100', avg_latency_ms: '100' }]], [[], []]);
    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(out.errorRatePct.current).toBe(5);
    expect(out.slaCompliancePct.current).toBe(95);
  });

  it('handles empty windows (no runs, no flows)', async () => {
    const { svc } = build([[{ succeeded: '0', failed: '0', ended: '0', total: '0', avg_latency_ms: null }], [{ succeeded: '0', failed: '0', ended: '0', total: '0', avg_latency_ms: null }]], [[], []]);
    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(out.eventsPerMin.current).toBe(0);
    expect(out.errorRatePct.current).toBe(0);
    expect(out.avgLatencyMs.current).toBe(0);
    expect(out.activeConnectors.current).toBe(0);
  });

  it('emits ISO timestamps for window bounds and generatedAt', async () => {
    const { svc } = build([[{ succeeded: '0', failed: '0', ended: '0', total: '0', avg_latency_ms: null }], [{ succeeded: '0', failed: '0', ended: '0', total: '0', avg_latency_ms: null }]], [[], []]);
    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(out.generatedAt).toBe('2026-05-09T12:00:00.000Z');
    expect(out.windowEnd).toBe('2026-05-09T12:00:00.000Z');
    expect(out.windowStart).toBe('2026-05-08T12:00:00.000Z');
  });

  it('countActiveConnectors SQL includes deletedDate IS NULL predicate (svc-17-F2)', async () => {
    // Verify soft-deleted flows are excluded: the SQL passed to the query must
    // contain the deletedDate IS NULL guard so TypeORM's auto-filter (which
    // raw SQL bypasses) is replicated manually.
    const { svc, flowsRepo } = build([[{ succeeded: '0', failed: '0', ended: '0', total: '0', avg_latency_ms: null }], []], [[], []]);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    const sql: string = flowsRepo.query.mock.calls[0][0];
    expect(sql).toContain('"deletedDate" IS NULL');
  });

  it('countActiveConnectors excludes built-in namespaces including generic', async () => {
    const { svc, flowsRepo } = build([[{ succeeded: '0', failed: '0', ended: '0', total: '0', avg_latency_ms: null }], []], [[], []]);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    const sql: string = flowsRepo.query.mock.calls[0][0];
    expect(sql).toContain("('core','kineticflux','generic')");
  });
});
