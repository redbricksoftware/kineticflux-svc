import { Test } from '@nestjs/testing';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformImpersonationController } from './platformImpersonation.controller.js';
import { PlatformImpersonationService } from '../services/platformImpersonation.service.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { assertControllerGuardMetadata } from '../../../test-support/assertControllerGuardMetadata.js';

describe('PlatformImpersonationController — authz wiring (SVC-TEST-117)', () => {
  // The per-route permission SPLIT is the point of this pin: start/end/current
  // are gated by the lighter PLATFORM_IMPERSONATE, while history/sessionDetail
  // (oversight of OTHER admins' sessions) require the stronger PLATFORM_ADMIN.
  // A downgrade of either handler (e.g. history silently dropping to
  // PLATFORM_IMPERSONATE) previously passed every unit test green.
  it('carries the platform guard trio + the PLATFORM_IMPERSONATE/PLATFORM_ADMIN handler split', () => {
    assertControllerGuardMetadata({
      controllerClass: PlatformImpersonationController,
      expectedGuards: [AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard],
      handlerPermissions: {
        start: [PermissionENUM.PLATFORM_IMPERSONATE],
        end: [PermissionENUM.PLATFORM_IMPERSONATE],
        current: [PermissionENUM.PLATFORM_IMPERSONATE],
        history: [PermissionENUM.PLATFORM_ADMIN],
        sessionDetail: [PermissionENUM.PLATFORM_ADMIN],
      },
    });
  });
});

describe('PlatformImpersonationController', () => {
  let ctrl: PlatformImpersonationController;
  let svc: {
    start: jest.Mock;
    end: jest.Mock;
    getCurrent: jest.Mock;
    listHistory: jest.Mock;
    getSessionDetail: jest.Mock;
  };

  beforeEach(async () => {
    svc = {
      start: jest.fn().mockResolvedValue({ id: 'sess-1', expiresAt: new Date() }),
      end: jest.fn().mockResolvedValue(undefined),
      getCurrent: jest.fn().mockResolvedValue(null),
      listHistory: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
      getSessionDetail: jest.fn().mockResolvedValue({ session: {}, elevations: [] }),
    };
    const mod = await Test.createTestingModule({
      controllers: [PlatformImpersonationController],
      providers: [{ provide: PlatformImpersonationService, useValue: svc }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = mod.get(PlatformImpersonationController);
  });

  it('start passes admin context from req.user.sub + req.platformRole into the service', async () => {
    const req = { user: { sub: 'admin-1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as PlatformRequest;
    const body = { targetUserId: '00000000-0000-0000-0000-000000000001', targetOrgId: '00000000-0000-0000-0000-000000000002', reason: 'investigating SUP-1234' };
    await ctrl.start(body, req);
    expect(svc.start).toHaveBeenCalledWith({
      adminUserId: 'admin-1',
      adminRole: 'PLATFORM_ADMIN',
      ...body,
    });
  });

  it('end passes admin context with endReason="user"', async () => {
    const req = { user: { sub: 'admin-1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as PlatformRequest;
    await ctrl.end(req);
    expect(svc.end).toHaveBeenCalledWith({ adminUserId: 'admin-1', adminRole: 'PLATFORM_ADMIN', endReason: 'user' });
  });

  it('current calls getCurrent with admin sub', async () => {
    const req = { user: { sub: 'admin-1' } } as unknown as PlatformRequest;
    await ctrl.current(req);
    expect(svc.getCurrent).toHaveBeenCalledWith('admin-1');
  });

  it('history forwards query params', async () => {
    await ctrl.history({ cursor: 'c', limit: 25, adminUserId: 'a', targetOrgId: 'o', since: '2026-05-01T00:00:00Z' });
    expect(svc.listHistory).toHaveBeenCalledWith({
      cursor: 'c',
      limit: 25,
      adminUserId: 'a',
      targetOrgId: 'o',
      since: '2026-05-01T00:00:00Z',
      until: undefined,
    });
  });

  it('sessionDetail forwards the path param', async () => {
    await ctrl.sessionDetail('sess-x');
    expect(svc.getSessionDetail).toHaveBeenCalledWith('sess-x');
  });
});
