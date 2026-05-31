import { Test } from '@nestjs/testing';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformDashboardService } from '../services/platformDashboard.service.js';
import { PlatformDashboardController } from './platformDashboard.controller.js';

describe('PlatformDashboardController', () => {
  let ctrl: PlatformDashboardController;
  const svc = { getDashboard: jest.fn() };

  beforeEach(async () => {
    svc.getDashboard.mockReset();
    const mod = await Test.createTestingModule({
      controllers: [PlatformDashboardController],
      providers: [{ provide: PlatformDashboardService, useValue: svc }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = mod.get(PlatformDashboardController);
  });

  const fakeReq = { user: { sub: 'u1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as PlatformRequest;

  it('GET /platform/dashboard defaults to 24h window', async () => {
    svc.getDashboard.mockResolvedValue({ kpis: {}, runsOverTime: [], topOrgs: [] });
    await ctrl.getDashboard({}, fakeReq);
    expect(svc.getDashboard).toHaveBeenCalledWith({ window: '24h' });
  });

  it('accepts window = 7d and 30d', async () => {
    svc.getDashboard.mockResolvedValue({ kpis: {}, runsOverTime: [], topOrgs: [] });
    await ctrl.getDashboard({ window: '7d' }, fakeReq);
    expect(svc.getDashboard).toHaveBeenLastCalledWith({ window: '7d' });
    await ctrl.getDashboard({ window: '30d' }, fakeReq);
    expect(svc.getDashboard).toHaveBeenLastCalledWith({ window: '30d' });
  });
});
