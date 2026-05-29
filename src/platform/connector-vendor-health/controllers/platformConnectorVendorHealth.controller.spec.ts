import { PlatformConnectorVendorHealthController } from './platformConnectorVendorHealth.controller.js';

describe('PlatformConnectorVendorHealthController', () => {
  it('delegates to snapshotSvc.build()', async () => {
    const dto = {
      kpi: { totalCalls: 0, totalErrors: 0, errorRate: 0 },
      vendors: [],
      recentFailures: [],
      snapshotAt: '2026-05-24T12:00:00.000Z',
    };
    const svc = { build: jest.fn().mockResolvedValue(dto) } as any;
    const ctrl = new PlatformConnectorVendorHealthController(svc);
    expect(await ctrl.snapshot()).toBe(dto);
    expect(svc.build).toHaveBeenCalledTimes(1);
  });
});
