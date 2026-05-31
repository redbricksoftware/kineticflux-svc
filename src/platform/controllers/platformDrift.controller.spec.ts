import { Test } from '@nestjs/testing';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformDriftService } from '../services/platformDrift.service.js';
import { PlatformDriftController } from './platformDrift.controller.js';

describe('PlatformDriftController', () => {
  let ctrl: PlatformDriftController;
  const svc = { listDrift: jest.fn() };

  beforeEach(async () => {
    svc.listDrift.mockReset();
    const mod = await Test.createTestingModule({
      controllers: [PlatformDriftController],
      providers: [{ provide: PlatformDriftService, useValue: svc }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = mod.get(PlatformDriftController);
  });

  const fakeReq = { user: { sub: 'u1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as PlatformRequest;

  it('GET /platform/drift defaults: limit=50, cursor=null, minVersionsBehind=1', async () => {
    svc.listDrift.mockResolvedValue({ items: [], nextCursor: null });
    await ctrl.list({}, fakeReq);
    expect(svc.listDrift).toHaveBeenCalledWith({
      limit: 50,
      cursor: null,
      organizationId: undefined,
      componentName: undefined,
      minVersionsBehind: 1,
    });
  });

  it('passes through all query params when supplied', async () => {
    svc.listDrift.mockResolvedValue({ items: [], nextCursor: null });
    await ctrl.list({ limit: 10, cursor: 'o1|f1|v1', organizationId: 'o1', componentName: 'slack', minVersionsBehind: 3 }, fakeReq);
    expect(svc.listDrift).toHaveBeenCalledWith({
      limit: 10,
      cursor: 'o1|f1|v1',
      organizationId: 'o1',
      componentName: 'slack',
      minVersionsBehind: 3,
    });
  });

  it('returns the svc result directly', async () => {
    const payload = {
      items: [
        {
          organizationId: 'o1',
          organizationName: 'Acme',
          externalOrgId: 'ACME-001',
          flowId: 'f1',
          flowName: 'Flow1',
          vertexId: 'v1',
          componentName: 'slack.send',
          currentVersion: 1,
          latestVersion: 3,
          versionsBehind: 2,
        },
      ],
      nextCursor: null,
    };
    svc.listDrift.mockResolvedValue(payload);
    const result = await ctrl.list({}, fakeReq);
    expect(result).toEqual(payload);
  });
});
