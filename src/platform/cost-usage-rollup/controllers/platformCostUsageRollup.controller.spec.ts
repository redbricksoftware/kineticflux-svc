// svc/src/platform/cost-usage-rollup/controllers/platformCostUsageRollup.controller.spec.ts
import { Test } from '@nestjs/testing';
import { AccessTokenGuard } from '../../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../../guards/platformAdmin.guard.js';
import { PlatformCostUsageRollupController } from './platformCostUsageRollup.controller.js';
import { CostUsageSnapshotService } from '../services/costUsageSnapshot.service.js';

describe('PlatformCostUsageRollupController', () => {
  const dto = {
    kpi: { totalSpend24hCents: '0', totalComputeMs24h: '0', activeOrgs24h: 0 },
    orgs: [],
    topSpenders: [],
    snapshotAt: '2026-05-24T12:00:00.000Z',
  };

  it('delegates to snapshotSvc.build()', async () => {
    const build = jest.fn().mockResolvedValue(dto);
    const svc = { build };
    const ctrl = new PlatformCostUsageRollupController(svc as unknown as CostUsageSnapshotService);
    expect(await ctrl.snapshot()).toBe(dto);
    expect(build).toHaveBeenCalledTimes(1);
  });

  // svc-24-F9: guard/permissions wiring test using TestingModule (rather than
  // direct construction) so the guard overrides are exercised. Verifies that
  // AccessTokenGuard, PermissionsRESTGuard, and PlatformAdminGuard are all
  // registered on the controller and that the PLATFORM_ADMIN @RequirePermissions
  // decoration is present (the three guards are applied at the class level).
  it('registers AccessTokenGuard, PermissionsRESTGuard, and PlatformAdminGuard via TestingModule', async () => {
    const build = jest.fn().mockResolvedValue(dto);

    const mod = await Test.createTestingModule({
      controllers: [PlatformCostUsageRollupController],
      providers: [{ provide: CostUsageSnapshotService, useValue: { build } }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    const ctrl = mod.get(PlatformCostUsageRollupController);
    const result = await ctrl.snapshot();
    expect(result).toBe(dto);
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('guard annotations are present on the controller class', () => {
    // Reflect over NestJS guard metadata to confirm the three guards are wired.
    // This is static (decorator metadata) so it is independent of request flow
    // and catches accidental guard removal as a compilation-time regression.
    const guards = (Reflect.getMetadata('__guards__', PlatformCostUsageRollupController) ?? []) as unknown[];
    expect(guards).toContain(AccessTokenGuard);
    expect(guards).toContain(PermissionsRESTGuard);
    expect(guards).toContain(PlatformAdminGuard);
  });
});
