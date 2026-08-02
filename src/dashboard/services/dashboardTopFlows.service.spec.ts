import { FlowRun, TimeRangeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { DashboardTopFlowsService } from './dashboardTopFlows.service.js';
import { resolveDashboardWindow } from './dashboardWindow.util.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const NOW = new Date('2026-05-09T12:00:00.000Z');

describe('DashboardTopFlowsService', () => {
  function build(rows: unknown[]) {
    const query = jest.fn() as jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
    query.mockResolvedValue(rows);
    const repo = { query };
    const svc = new DashboardTopFlowsService(repo as unknown as Repository<FlowRun>);
    return { svc, repo };
  }

  it('scopes by org and respects limit', async () => {
    const { svc, repo } = build([]);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, 5, NOW);
    const [, params] = repo.query.mock.calls[0];
    expect(params[0]).toBe(ORG);
    expect(params[3]).toBe(5);
  });

  // SVC-TEST-073: repo.query is a jest.fn(), so the "scopes by org" test above
  // only proves param[0]===ORG got PASSED — it never proves the SQL text still
  // BINDS $1 to an organizationId predicate. A regression that deletes
  // `WHERE r."organizationId" = $1` while leaving the params array unchanged
  // would pass every other test in this file green. Assert the SQL string
  // itself, plus the exact window params bound to $2/$3 (via the same
  // resolveDashboardWindow the service calls internally — a real dependency,
  // not a mock).
  it('binds organizationId to $1 and the resolved window to $2/$3 in the SQL text (regression guard against a dropped WHERE clause)', async () => {
    const { svc, repo } = build([]);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, 5, NOW);
    const [sql, params] = repo.query.mock.calls[0];

    expect(sql).toContain('WHERE r."organizationId" = $1');
    expect(sql).toContain('AND r."enqueuedAt" >= $2');
    expect(sql).toContain('AND r."enqueuedAt" < $3');

    const expectedWindow = resolveDashboardWindow(TimeRangeENUM.LAST_24H, NOW);
    expect(params[0]).toBe(ORG);
    expect(params[1]).toEqual(expectedWindow.windowStart);
    expect(params[2]).toEqual(expectedWindow.windowEnd);
  });

  it('maps rows to TopFlowsRowDTO with rounded successPct', async () => {
    const { svc } = build([
      { flowId: 'f1', flow_name: 'Slack Welcome', total_runs: '100', success_pct: '99.234' },
      { flowId: 'f2', flow_name: 'Stripe Sync', total_runs: '50', success_pct: '0' },
    ]);
    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, 10, NOW);
    expect(out).toEqual([
      { flowId: 'f1', flowName: 'Slack Welcome', totalRuns: 100, successPct: 99.23 },
      { flowId: 'f2', flowName: 'Stripe Sync', totalRuns: 50, successPct: 0 },
    ]);
  });

  it('handles null success_pct (no terminal runs in the window)', async () => {
    const { svc } = build([{ flowId: 'f1', flow_name: 'F1', total_runs: '0', success_pct: null }]);
    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, 10, NOW);
    expect(out[0].successPct).toBe(0);
  });

  // SVC-BUG-101: the success_pct denominator must count only terminal OUTCOME
  // statuses, never every run in the window. Asserted against the emitted SQL
  // because the arithmetic itself lives in Postgres.
  it('divides success_pct by terminal-outcome runs only, not by COUNT(*)', async () => {
    const { svc, repo } = build([]);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, 10, NOW);
    const [sql] = repo.query.mock.calls[0];
    expect(sql).toContain(`NULLIF(COUNT(*) FILTER (WHERE r."status" IN ('SUCCEEDED','FAILED','TIMED_OUT')), 0)`);
    // The pre-fix denominator (every run, in-flight included) must be gone.
    expect(sql).not.toContain('NULLIF(COUNT(*), 0)');
    // QUEUED/RUNNING/CANCELLED are deliberately absent from the denominator.
    for (const excluded of ['QUEUED', 'RUNNING', 'CANCELLED']) {
      expect(sql).not.toContain(excluded);
    }
    // ...while total_runs stays the raw volume the widget orders by.
    expect(sql).toContain('COUNT(*)                                                AS total_runs');
  });
});
