import { FlowRun } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { DashboardHeatmapService } from './dashboardHeatmap.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const NOW = new Date('2026-05-09T12:00:00.000Z');

describe('DashboardHeatmapService', () => {
  function build(rows: unknown[]) {
    const query = jest.fn() as jest.Mock<Promise<unknown[]>, [string, [string, Date, Date, number]]>;
    query.mockResolvedValue(rows);
    const repo = { query };
    const svc = new DashboardHeatmapService(repo as unknown as Repository<FlowRun>);
    return { svc, repo };
  }

  it('passes org and 30-day window to the query', async () => {
    const { svc, repo } = build([]);
    await svc.get(ORG, NOW);
    const [, params] = repo.query.mock.calls[0];
    expect(params[0]).toBe(ORG);
    const windowStart = params[1];
    expect(NOW.getTime() - windowStart.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
    expect(params[2]).toBe(NOW);
    expect(params[3]).toBe(12);
  });

  it('maps rows to cells with rounded successPct and 0 for null', async () => {
    const { svc } = build([
      { flowId: 'f1', flow_name: 'Slack', bucket: '2026-05-08', total_runs: '124', success_pct: '96.5333' },
      { flowId: 'f1', flow_name: 'Slack', bucket: '2026-05-09', total_runs: '10', success_pct: null },
      { flowId: 'f2', flow_name: 'Stripe', bucket: '2026-05-08', total_runs: '50', success_pct: '80' },
    ]);
    const out = await svc.get(ORG, NOW);
    expect(out.cells).toEqual([
      { flowId: 'f1', bucket: '2026-05-08', successPct: 96.53, totalRuns: 124 },
      { flowId: 'f1', bucket: '2026-05-09', successPct: 0, totalRuns: 10 },
      { flowId: 'f2', bucket: '2026-05-08', successPct: 80, totalRuns: 50 },
    ]);
    expect(out.flowNames).toEqual({ f1: 'Slack', f2: 'Stripe' });
  });

  it('orders flowIds by descending total runs', async () => {
    const { svc } = build([
      { flowId: 'low', flow_name: 'Low', bucket: '2026-05-08', total_runs: '5', success_pct: '100' },
      { flowId: 'high', flow_name: 'High', bucket: '2026-05-08', total_runs: '50', success_pct: '100' },
      { flowId: 'low', flow_name: 'Low', bucket: '2026-05-09', total_runs: '5', success_pct: '100' },
      { flowId: 'high', flow_name: 'High', bucket: '2026-05-09', total_runs: '50', success_pct: '100' },
    ]);
    const out = await svc.get(ORG, NOW);
    expect(out.flowIds).toEqual(['high', 'low']);
  });

  it('returns empty payload when there are no runs', async () => {
    const { svc } = build([]);
    const out = await svc.get(ORG, NOW);
    expect(out).toEqual({ flowIds: [], flowNames: {}, cells: [] });
  });
});
