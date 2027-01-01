import { ConnectorHealthStatusENUM, FlowRunVertexResult, TimeRangeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { DashboardConnectorStatusService } from './dashboardConnectorStatus.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const NOW = new Date('2026-05-09T12:00:00.000Z');

describe('DashboardConnectorStatusService', () => {
  function build(rows: unknown[]) {
    const query = jest.fn() as jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
    query.mockResolvedValue(rows);
    const repo = { query };
    const svc = new DashboardConnectorStatusService(repo as unknown as Repository<FlowRunVertexResult>);
    return { svc, repo };
  }

  it('scopes by org', async () => {
    const { svc, repo } = build([]);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(repo.query.mock.calls[0][1][0]).toBe(ORG);
  });

  it('maps rows to ConnectorStatusRowDTO with correct bands and rounded values', async () => {
    const { svc } = build([
      { vendor: 'salesforce', succeeded: '50', failed: '50', total: '100', p50_latency_ms: '300.7' },
      { vendor: 'slack', succeeded: '99', failed: '1', total: '100', p50_latency_ms: '100' },
      { vendor: 'stripe', succeeded: '100', failed: '0', total: '100', p50_latency_ms: null },
    ]);

    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(out).toHaveLength(3);
    expect(out[0]).toEqual({ vendor: 'salesforce', displayName: 'salesforce', status: ConnectorHealthStatusENUM.ERROR, errorRatePct: 50, p50LatencyMs: 301, totalRuns: 100 });
    expect(out[1]).toEqual({ vendor: 'slack', displayName: 'slack', status: ConnectorHealthStatusENUM.DEGRADED, errorRatePct: 1, p50LatencyMs: 100, totalRuns: 100 });
    expect(out[2]).toEqual({ vendor: 'stripe', displayName: 'stripe', status: ConnectorHealthStatusENUM.HEALTHY, errorRatePct: 0, p50LatencyMs: null, totalRuns: 100 });
  });

  it('returns empty array for empty data', async () => {
    const { svc } = build([]);
    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(out).toEqual([]);
  });

  it('excludes built-in namespaces including generic', async () => {
    const { svc, repo } = build([]);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    const sql = repo.query.mock.calls[0][0];
    expect(sql).toContain("('core','kineticflux','generic')");
  });
});
