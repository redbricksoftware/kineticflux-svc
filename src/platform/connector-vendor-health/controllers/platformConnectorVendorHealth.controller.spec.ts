import { PlatformConnectorVendorHealthController } from './platformConnectorVendorHealth.controller.js';
import type { ConnectorVendorHealthSnapshotService } from '../services/connectorVendorHealthSnapshot.service.js';

describe('PlatformConnectorVendorHealthController', () => {
  it('delegates to snapshotSvc.build()', async () => {
    const dto = {
      kpi: { totalCalls: 0, totalErrors: 0, errorRate: 0 },
      vendors: [],
      recentFailures: [],
      snapshotAt: '2026-05-24T12:00:00.000Z',
    };
    const build = jest.fn().mockResolvedValue(dto);
    const svc = { build };
    const ctrl = new PlatformConnectorVendorHealthController(svc as unknown as ConnectorVendorHealthSnapshotService);
    expect(await ctrl.snapshot()).toBe(dto);
    expect(build).toHaveBeenCalledTimes(1);
  });
});
