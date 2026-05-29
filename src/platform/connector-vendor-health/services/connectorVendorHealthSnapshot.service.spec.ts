import { ConnectorVendorHealthSnapshotService } from './connectorVendorHealthSnapshot.service.js';

describe('ConnectorVendorHealthSnapshotService', () => {
  it('composes the two probes in parallel, derives KPI, stamps snapshotAt', async () => {
    const vendorBreakdown = {
      probe: jest.fn().mockResolvedValue([
        { vendor: 'slack', total: 12, succeeded: 8, failed: 3, failedHandled: 1, timedOut: 0, errorRate: 4 / 12, topErrorCode: 'RATE_LIMIT' },
        { vendor: 'stripe', total: 7, succeeded: 5, failed: 1, failedHandled: 0, timedOut: 1, errorRate: 2 / 7, topErrorCode: 'CARD_DECLINED' },
      ]),
    };
    const recentFailures = { probe: jest.fn().mockResolvedValue([]) };

    const svc = new ConnectorVendorHealthSnapshotService(
      vendorBreakdown as any,
      recentFailures as any,
    );

    const before = Date.now();
    const result = await svc.build();
    const after = Date.now();

    expect(vendorBreakdown.probe).toHaveBeenCalledTimes(1);
    expect(recentFailures.probe).toHaveBeenCalledTimes(1);

    expect(result.kpi.totalCalls).toBe(19);
    expect(result.kpi.totalErrors).toBe(6);
    expect(result.kpi.errorRate).toBeCloseTo(6 / 19, 4);

    expect(result.vendors).toHaveLength(2);
    expect(result.recentFailures).toEqual([]);

    const ts = Date.parse(result.snapshotAt);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  it('runs the two probes in parallel (Promise.all)', async () => {
    const resolveOrder: string[] = [];
    const slow = (label: string, value: any, ms: number) => ({
      probe: jest.fn().mockImplementation(
        () =>
          new Promise((r) =>
            setTimeout(() => {
              resolveOrder.push(label);
              r(value);
            }, ms),
          ),
      ),
    });
    const svc = new ConnectorVendorHealthSnapshotService(
      slow('vendors', [], 20) as any,
      slow('failures', [], 10) as any,
    );

    const t0 = Date.now();
    await svc.build();
    const elapsed = Date.now() - t0;

    expect(resolveOrder).toEqual(['failures', 'vendors']);
    expect(elapsed).toBeLessThan(40); // serial would be ≥30ms; parallel ~20ms
  });

  it('zero-vendors → KPI all zero and errorRate 0', async () => {
    const svc = new ConnectorVendorHealthSnapshotService(
      { probe: jest.fn().mockResolvedValue([]) } as any,
      { probe: jest.fn().mockResolvedValue([]) } as any,
    );
    const result = await svc.build();
    expect(result.kpi).toEqual({ totalCalls: 0, totalErrors: 0, errorRate: 0 });
  });
});
