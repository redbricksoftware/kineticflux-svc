// T8 hasn't bumped the shared-dto SHA yet, so this subpath doesn't exist in node_modules.
// Mock it so Jest can resolve the controller import without requiring the real dist.
jest.mock(
  '@kineticflux/shared-dto/health/webhookDeliverability.dto',
  () => ({
    WebhookDeliverabilitySnapshotDTO: class WebhookDeliverabilitySnapshotDTO {},
  }),
  { virtual: true },
);

import { PlatformWebhookDeliverabilityController } from './platformWebhookDeliverability.controller.js';

describe('PlatformWebhookDeliverabilityController', () => {
  it('delegates to snapshotSvc.build()', async () => {
    const dto = {
      inboundKpi: { total: 0, accepted: 0, rejected: 0 },
      inboundHourly: [],
      vendors: [],
      outboundDlq: [],
      snapshotAt: '2026-05-24T12:00:00.000Z',
    };
    const svc = { build: jest.fn().mockResolvedValue(dto) } as any;
    const ctrl = new PlatformWebhookDeliverabilityController(svc);
    expect(await ctrl.snapshot()).toBe(dto);
    expect(svc.build).toHaveBeenCalledTimes(1);
  });
});
