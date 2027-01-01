import { ConnectorHealthStatusENUM, Flow, FlowRunVertexResult, TimeRangeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { DashboardConnectorHealthService, bandFor } from './dashboardConnectorHealth.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const NOW = new Date('2026-05-09T12:00:00.000Z');

describe('bandFor', () => {
  it('maps error rates to the correct band', () => {
    expect(bandFor(0)).toBe(ConnectorHealthStatusENUM.HEALTHY);
    expect(bandFor(0.5)).toBe(ConnectorHealthStatusENUM.HEALTHY);
    expect(bandFor(1)).toBe(ConnectorHealthStatusENUM.DEGRADED);
    expect(bandFor(9.99)).toBe(ConnectorHealthStatusENUM.DEGRADED);
    expect(bandFor(10)).toBe(ConnectorHealthStatusENUM.ERROR);
    expect(bandFor(100)).toBe(ConnectorHealthStatusENUM.ERROR);
  });
});

describe('DashboardConnectorHealthService', () => {
  function build(vendorRows: unknown[], configuredRows: unknown[]) {
    const frvrQuery = jest.fn() as jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
    frvrQuery.mockResolvedValue(vendorRows);
    const flowsQuery = jest.fn() as jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
    flowsQuery.mockResolvedValue(configuredRows);
    const frvr = { query: frvrQuery };
    const flows = { query: flowsQuery };
    const svc = new DashboardConnectorHealthService(frvr as unknown as Repository<FlowRunVertexResult>, flows as unknown as Repository<Flow>);
    return { svc, frvr, flows };
  }

  it('counts vendors per band and PAUSED for configured-but-unused', async () => {
    const { svc } = build(
      [
        { vendor: 'slack', succeeded: '99', failed: '1', total: '100' }, // 1% -> DEGRADED
        { vendor: 'stripe', succeeded: '100', failed: '0', total: '100' }, // 0% -> HEALTHY
        { vendor: 'salesforce', succeeded: '70', failed: '30', total: '100' }, // 30% -> ERROR
      ],
      [{ vendor: 'slack' }, { vendor: 'stripe' }, { vendor: 'salesforce' }, { vendor: 'github' }],
    );

    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(out).toEqual({ healthy: 1, degraded: 1, error: 1, paused: 1, total: 4 });
  });

  it('scopes by org', async () => {
    const { svc, frvr, flows } = build([], []);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(frvr.query.mock.calls[0][1][0]).toBe(ORG);
    expect(flows.query.mock.calls[0][1][0]).toBe(ORG);
  });

  it('returns zero counts for empty data', async () => {
    const { svc } = build([], []);
    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(out).toEqual({ healthy: 0, degraded: 0, error: 0, paused: 0, total: 0 });
  });

  it('configuredVendors SQL includes deletedDate IS NULL predicate (svc-17-F2)', async () => {
    // Verify soft-deleted flows are excluded from the PAUSED vendor count:
    // raw SQL bypasses TypeORM's automatic WHERE deletedDate IS NULL, so the
    // predicate must be in the query string explicitly.
    const { svc, flows } = build([], []);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    const sql: string = flows.query.mock.calls[0][0];
    expect(sql).toContain('"deletedDate" IS NULL');
  });

  it('excludes built-in namespaces including generic in both queries', async () => {
    const { svc, frvr, flows } = build([], []);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(frvr.query.mock.calls[0][0]).toContain("('core','kineticflux','generic')");
    expect(flows.query.mock.calls[0][0]).toContain("('core','kineticflux','generic')");
  });
});
