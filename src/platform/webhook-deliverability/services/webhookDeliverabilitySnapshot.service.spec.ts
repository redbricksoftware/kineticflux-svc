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

  it('runs the three probes in parallel (Promise.all)', async () => {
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

    const t0 = Date.now();
    await svc.build();
    const elapsed = Date.now() - t0;

    expect(resolveOrder).toEqual(['vendors', 'inbound', 'dlq']);
    expect(elapsed).toBeLessThan(50); // serial would be >=60ms
  });
});
