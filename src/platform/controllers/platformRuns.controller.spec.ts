import { Test } from '@nestjs/testing';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformRunsService } from '../services/platformRuns.service.js';
import { PlatformRunsController } from './platformRuns.controller.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { assertControllerGuardMetadata } from '../../../test-support/assertControllerGuardMetadata.js';

describe('PlatformRunsController — authz wiring (SVC-TEST-117)', () => {
  it('carries the platform guard trio and requires PLATFORM_ADMIN (class-level)', () => {
    assertControllerGuardMetadata({
      controllerClass: PlatformRunsController,
      expectedGuards: [AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard],
      classPermissions: [PermissionENUM.PLATFORM_ADMIN],
    });
  });
});

describe('PlatformRunsController', () => {
  let ctrl: PlatformRunsController;
  const svc = { listFailedRuns: jest.fn() };
  const fakeReq = { user: { sub: 'u1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as PlatformRequest;

  beforeEach(async () => {
    svc.listFailedRuns.mockReset();
    const mod = await Test.createTestingModule({
      controllers: [PlatformRunsController],
      providers: [{ provide: PlatformRunsService, useValue: svc }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = mod.get(PlatformRunsController);
  });

  it('GET /platform/runs/failed passes query through to service with defaults', async () => {
    svc.listFailedRuns.mockResolvedValue({ items: [], nextCursor: null });
    await ctrl.list({}, fakeReq);
    expect(svc.listFailedRuns).toHaveBeenCalledWith(expect.objectContaining({ limit: 50, cursor: null, window: '24h' }));
  });

  it('GET /platform/runs/failed applies explicit limit, cursor, window and organizationId', async () => {
    svc.listFailedRuns.mockResolvedValue({ items: [], nextCursor: null });
    await ctrl.list({ limit: 10, cursor: '2026-05-17T08:00:00Z', window: '7d', organizationId: 'o9' }, fakeReq);
    expect(svc.listFailedRuns).toHaveBeenCalledWith(expect.objectContaining({ limit: 10, cursor: '2026-05-17T08:00:00Z', window: '7d', organizationId: 'o9' }));
  });

  it('GET /platform/runs/failed returns service result', async () => {
    const mockResult = {
      items: [
        {
          flowRunId: 'r1',
          organizationId: 'o1',
          organizationName: 'Acme',
          externalOrgId: null,
          flowId: 'f1',
          flowName: 'Flow1',
          status: 'FAILED' as const,
          startedAt: '2026-05-17T09:00:00.000Z',
          finishedAt: null,
        },
      ],
      nextCursor: null,
    };
    svc.listFailedRuns.mockResolvedValue(mockResult);
    const result = await ctrl.list({}, fakeReq);
    expect(result).toEqual(mockResult);
  });
});
