import { WebhookDeliverabilitySnapshotService } from './webhookDeliverabilitySnapshot.service.js';
import type { InboundRollupProbe } from '../probes/inboundRollup.probe.js';
import type { VendorBreakdownProbe } from '../probes/vendorBreakdown.probe.js';
import type { OutboundDlqProbe } from '../probes/outboundDlq.probe.js';

describe('WebhookDeliverabilitySnapshotService', () => {
  it('composes the three probes in parallel and stamps snapshotAt', async () => {
    const inboundRollup = {
      probe: jest.fn().mockResolvedValue({
        kpi: { total: 1, accepted: 1, rejected: 0 },
        hourly: [{ hourStart: 'h', accepted: 1, rejected: 0 }],
      }),
    };
    const vendorBreakdown = {
      probe: jest.fn().mockResolvedValue([{ vendor: 'Stripe', total: 1, accepted: 1, rejected: 0, topRejectReason: null }]),
    };
    const outboundDlq = { probe: jest.fn().mockResolvedValue([]) };

    const svc = new WebhookDeliverabilitySnapshotService(inboundRollup as unknown as InboundRollupProbe, vendorBreakdown as unknown as VendorBreakdownProbe, outboundDlq as unknown as OutboundDlqProbe);

    const before = Date.now();
    const result = await svc.build();
    const after = Date.now();

    expect(inboundRollup.probe).toHaveBeenCalledTimes(1);
    expect(vendorBreakdown.probe).toHaveBeenCalledTimes(1);
    expect(outboundDlq.probe).toHaveBeenCalledTimes(1);

    expect(result.inboundKpi).toEqual({ total: 1, accepted: 1, rejected: 0 });
    expect(result.inboundHourly).toHaveLength(1);
    expect(result.vendors).toHaveLength(1);
    expect(result.outboundDlq).toEqual([]);

    const ts = Date.parse(result.snapshotAt);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  // SVC-FLAKE-WEBHOOK-SNAPSHOT: this used to assert `elapsed < 50` against
  // real 10/20/30ms setTimeout probes (serial would be >=60ms) — an 8ms
  // dead zone against real wall-clock scheduling that flakes under load, with
  // no way to widen the bound without also weakening what it proves. Fake
  // timers make the probes' delays deterministic (no real time passes, so
  // machine load can't perturb them), and `resolveOrder` is a STRUCTURAL
  // proof of parallelism that doesn't need a timing margin at all: array
  // literal evaluation (`Promise.all([a(), b(), c()])`) calls all three
  // probes — and so schedules all three setTimeouts — in the same
  // synchronous tick, so they fire in DELAY order (10, 20, 30) regardless of
  // real elapsed time. A SERIAL implementation (`await a(); await b(); await
  // c();`) would not even schedule the 10ms one until the 20ms one had
  // already resolved, producing `['inbound', 'vendors', 'dlq']` instead —
  // this is what the assertion actually distinguishes, not wall-clock speed.
  it('runs the three probes in parallel (Promise.all)', async () => {
    jest.useFakeTimers();
    try {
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
      const svc = new WebhookDeliverabilitySnapshotService(
        slow('inbound', { kpi: { total: 0, accepted: 0, rejected: 0 }, hourly: [] }, 20) as unknown as InboundRollupProbe,
        slow('vendors', [], 10) as unknown as VendorBreakdownProbe,
        slow('dlq', [], 30) as unknown as OutboundDlqProbe,
      );

      const buildPromise = svc.build();
      await jest.advanceTimersByTimeAsync(30); // covers the longest probe delay
      await buildPromise;

      expect(resolveOrder).toEqual(['vendors', 'inbound', 'dlq']);
    } finally {
      jest.useRealTimers();
    }
  });
});
