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
import type { WebhookDeliverabilitySnapshotService } from '../services/webhookDeliverabilitySnapshot.service.js';

describe('PlatformWebhookDeliverabilityController', () => {
  it('delegates to snapshotSvc.build()', async () => {
    const dto = {
      inboundKpi: { total: 0, accepted: 0, rejected: 0 },
      inboundHourly: [],
      vendors: [],
      outboundDlq: [],
      snapshotAt: '2026-05-24T12:00:00.000Z',
    };
    const build = jest.fn().mockResolvedValue(dto);
    const svc = { build };
    const ctrl = new PlatformWebhookDeliverabilityController(svc as unknown as WebhookDeliverabilitySnapshotService);
    expect(await ctrl.snapshot()).toBe(dto);
    expect(build).toHaveBeenCalledTimes(1);
  });
});
