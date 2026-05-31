import { Test } from '@nestjs/testing';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformFlowsService } from '../services/platformFlows.service.js';
import { PlatformFlowsController } from './platformFlows.controller.js';

describe('PlatformFlowsController', () => {
  let ctrl: PlatformFlowsController;
  const svc = { listFlows: jest.fn(), getFlowDetail: jest.fn() };
  const fakeReq = { user: { sub: 'u1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as PlatformRequest;

  beforeEach(async () => {
    svc.listFlows.mockReset();
    svc.getFlowDetail.mockReset();
    const mod = await Test.createTestingModule({
      controllers: [PlatformFlowsController],
      providers: [{ provide: PlatformFlowsService, useValue: svc }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = mod.get(PlatformFlowsController);
  });

  it('GET /platform/flows passes query through to service with defaults', async () => {
    svc.listFlows.mockResolvedValue({ items: [], nextCursor: null });
    await ctrl.list({}, fakeReq);
    expect(svc.listFlows).toHaveBeenCalledWith(expect.objectContaining({ limit: 25, cursor: null }));
  });

  it('GET /platform/flows applies filters', async () => {
    svc.listFlows.mockResolvedValue({ items: [], nextCursor: null });
    await ctrl.list({ limit: 10, organizationId: 'o1', isActive: 'true' }, fakeReq);
    expect(svc.listFlows).toHaveBeenCalledWith(expect.objectContaining({ limit: 10, organizationId: 'o1', isActive: true }));
  });

  it('GET /platform/flows/:orgId/:flowId returns detail', async () => {
    svc.getFlowDetail.mockResolvedValue({ flowId: 'f1' });
    await ctrl.detail('o1', 'f1', fakeReq);
    expect(svc.getFlowDetail).toHaveBeenCalledWith('o1', 'f1');
  });
});
