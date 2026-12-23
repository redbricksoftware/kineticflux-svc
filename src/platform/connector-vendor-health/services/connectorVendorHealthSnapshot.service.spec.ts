import { ConnectorVendorHealthSnapshotService } from './connectorVendorHealthSnapshot.service.js';
import type { VendorBreakdownProbe } from '../probes/vendorBreakdown.probe.js';
import type { RecentVendorFailuresProbe } from '../probes/recentVendorFailures.probe.js';

describe('ConnectorVendorHealthSnapshotService', () => {
  it('composes the two probes in parallel, derives KPI, stamps snapshotAt', async () => {
    const vendorBreakdown = {
      probe: jest.fn().mockResolvedValue([
        { vendor: 'slack', total: 12, succeeded: 8, failed: 3, failedHandled: 1, timedOut: 0, errorRate: 4 / 12, topErrorCode: 'RATE_LIMIT' },
        { vendor: 'stripe', total: 7, succeeded: 5, failed: 1, failedHandled: 0, timedOut: 1, errorRate: 2 / 7, topErrorCode: 'CARD_DECLINED' },
      ]),
    };
    const recentFailures = { probe: jest.fn().mockResolvedValue([]) };

    const svc = new ConnectorVendorHealthSnapshotService(vendorBreakdown as unknown as VendorBreakdownProbe, recentFailures as unknown as RecentVendorFailuresProbe);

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
    const slow = (label: string, value: unknown, ms: number) => ({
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
    const svc = new ConnectorVendorHealthSnapshotService(slow('vendors', [], 20) as unknown as VendorBreakdownProbe, slow('failures', [], 10) as unknown as RecentVendorFailuresProbe);

    await svc.build();

    // Behavioral assertion: the faster probe (10ms) resolves before the slower one (20ms).
    // If probes ran serially, 'vendors' would appear first (called first); 'failures' first
    // proves Promise.all (parallel) execution.
    expect(resolveOrder).toEqual(['failures', 'vendors']);
    // Wall-clock assertion intentionally removed — it is inherently flaky under CPU load.
    // The resolveOrder check above is the definitive parallelism proof.
  });

  it('zero-vendors → KPI all zero and errorRate 0', async () => {
    const svc = new ConnectorVendorHealthSnapshotService({ probe: jest.fn().mockResolvedValue([]) } as unknown as VendorBreakdownProbe, { probe: jest.fn().mockResolvedValue([]) } as unknown as RecentVendorFailuresProbe);
    const result = await svc.build();
    expect(result.kpi).toEqual({ totalCalls: 0, totalErrors: 0, errorRate: 0 });
  });

  describe('is shared by all who look at the page (svc-080-04)', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const make = (probe: jest.Mock) => new ConnectorVendorHealthSnapshotService({ probe } as unknown as VendorBreakdownProbe, { probe: jest.fn().mockResolvedValue([]) } as unknown as RecentVendorFailuresProbe);

    it('for 20 seconds, so that the next question of the same page gets a new one', async () => {
      const probe = jest.fn().mockResolvedValue([]);
      const svc = make(probe);
      const [first, second] = await Promise.all([svc.build(), svc.build()]);
      expect(second).toBe(first);
      jest.advanceTimersByTime(19_000);
      expect(await svc.build()).toBe(first);
      expect(probe).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(2_000);
      expect((await svc.build()).snapshotAt).not.toBe(first.snapshotAt);
      expect(probe).toHaveBeenCalledTimes(2);
    });

    it('but not one that failed', async () => {
      const probe = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue([]);
      const svc = make(probe);
      await expect(svc.build()).rejects.toThrow('down');
      await expect(svc.build()).resolves.toMatchObject({ vendors: [] });
    });
  });
});
