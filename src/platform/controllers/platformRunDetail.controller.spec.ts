import { NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformRunsService } from '../services/platformRuns.service.js';
import { PlatformRunDetailController } from './platformRunDetail.controller.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { assertControllerGuardMetadata } from '../../../test-support/assertControllerGuardMetadata.js';

describe('PlatformRunDetailController — authz wiring (SVC-TEST-117)', () => {
  it('carries the platform guard trio and requires PLATFORM_ADMIN (class-level)', () => {
    assertControllerGuardMetadata({
      controllerClass: PlatformRunDetailController,
      expectedGuards: [AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard],
      classPermissions: [PermissionENUM.PLATFORM_ADMIN],
    });
  });
});

describe('PlatformRunDetailController', () => {
  let ctrl: PlatformRunDetailController;
  const svc = { getRunDetail: jest.fn() };
  const fakeReq = { user: { sub: 'u1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as PlatformRequest;

  const detailFixture = {
    flowRunId: 'run-uuid-1',
    organizationId: 'org-uuid-1',
    organizationName: 'Acme Corp',
    externalOrgId: 'ACME-001',
    flowId: 'flow-uuid-1',
    flowName: 'My Flow',
    flowVersionId: 'ver-uuid-1',
    status: RunStatusENUM.SUCCEEDED,
    triggeredBy: RunTriggerENUM.API,
    enqueuedAt: '2026-06-06T10:00:00.000Z',
    startedAt: '2026-06-06T10:00:01.000Z',
    finishedAt: '2026-06-06T10:00:05.000Z',
    attempt: 1,
    maxRetries: 3,
    totalCostMicros: '1234',
    unpricedCallCount: 2,
    error: null,
  };

  beforeEach(async () => {
    svc.getRunDetail.mockReset();
    const mod = await Test.createTestingModule({
      controllers: [PlatformRunDetailController],
      providers: [{ provide: PlatformRunsService, useValue: svc }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = mod.get(PlatformRunDetailController);
  });

  it('GET /platform/runs/:flowRunId delegates to service with flowRunId', async () => {
    svc.getRunDetail.mockResolvedValue(detailFixture);
    await ctrl.get('run-uuid-1', fakeReq);
    expect(svc.getRunDetail).toHaveBeenCalledWith('run-uuid-1');
  });

  it('GET /platform/runs/:flowRunId returns the service result DTO', async () => {
    svc.getRunDetail.mockResolvedValue(detailFixture);
    const result = await ctrl.get('run-uuid-1', fakeReq);
    expect(result).toEqual(detailFixture);
  });

  it('propagates NotFoundException from service when run is missing', async () => {
    svc.getRunDetail.mockRejectedValue(new NotFoundException('Run missing-uuid not found.'));
    await expect(ctrl.get('missing-uuid', fakeReq)).rejects.toBeInstanceOf(NotFoundException);
  });

  /**
   * ROUTE-COLLISION DESIGN NOTE (svc-24-F5):
   * `PlatformRunsController` is registered BEFORE `PlatformRunDetailController` in
   * platform.module.ts controllers array. NestJS resolves routes in registration
   * order, so the literal `/platform/runs/failed` (from `PlatformRunsController`)
   * takes priority over the param route `/platform/runs/:flowRunId` defined here.
   * Additionally, ParseUUIDPipe on `:flowRunId` rejects the string "failed" (not a
   * valid UUID v4/v5/etc.) with a 400 before `getRunDetail` is ever called.
   *
   * The prior unit-test assertion was vacuously true (it never invoked the
   * controller, so the mock was never called). Real coverage of this route-priority
   * concern requires a full request pipeline (e2e). Removed the tautological case;
   * the design note is preserved here for future e2e authoring.
   */
});
