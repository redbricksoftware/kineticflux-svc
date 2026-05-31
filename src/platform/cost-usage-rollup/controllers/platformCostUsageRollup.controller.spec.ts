// svc/src/platform/cost-usage-rollup/controllers/platformCostUsageRollup.controller.spec.ts
import { PlatformCostUsageRollupController } from './platformCostUsageRollup.controller.js';
import type { CostUsageSnapshotService } from '../services/costUsageSnapshot.service.js';

describe('PlatformCostUsageRollupController', () => {
  it('delegates to snapshotSvc.build()', async () => {
    const dto = {
      kpi: { totalSpend24hCents: '0', totalComputeMs24h: '0', activeOrgs24h: 0 },
      orgs: [],
      topSpenders: [],
      snapshotAt: '2026-05-24T12:00:00.000Z',
    };
    const build = jest.fn().mockResolvedValue(dto);
    const svc = { build };
    const ctrl = new PlatformCostUsageRollupController(svc as unknown as CostUsageSnapshotService);
    expect(await ctrl.snapshot()).toBe(dto);
    expect(build).toHaveBeenCalledTimes(1);
  });
});
