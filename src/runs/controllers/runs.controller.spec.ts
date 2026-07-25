import { Test, TestingModule } from '@nestjs/testing';
import { FlowRun, PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import { Reflector } from '@nestjs/core';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator.js';
import { OrgRunRateLimitGuard } from '../guards/org-run-rate-limit.guard.js';
import type { RequestUser } from '../../auth/decorators/user.decorator.js';
import { RunsBulkRerunService } from '../services/runsBulkRerun.service.js';
import { RunsCancelService } from '../services/runsCancel.service.js';
import { RunsChainService } from '../services/runsChain.service.js';
import { RunsQueryService } from '../services/runsQuery.service.js';
import { RunsRerunService } from '../services/runsRerun.service.js';
import { RunsController } from './runs.controller.js';

describe('RunsController', () => {
  let controller: RunsController;
  const rerun = { rerun: jest.fn() };
  const bulkRerun = { rerunBulk: jest.fn(), rerunFailed: jest.fn() };
  const cancel = { cancel: jest.fn() };
  const query = { get: jest.fn(), list: jest.fn(), listFlowFilterOptions: jest.fn() };
  const chain = { getChain: jest.fn() };

  beforeEach(async () => {
    rerun.rerun.mockReset();
    bulkRerun.rerunBulk.mockReset();
    bulkRerun.rerunFailed.mockReset();
    cancel.cancel.mockReset();
    query.get.mockReset();
    query.list.mockReset();
    query.listFlowFilterOptions.mockReset();
    chain.getChain.mockReset();

    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [RunsController],
      providers: [
        { provide: RunsRerunService, useValue: rerun },
        { provide: RunsBulkRerunService, useValue: bulkRerun },
        { provide: RunsCancelService, useValue: cancel },
        { provide: RunsQueryService, useValue: query },
        { provide: RunsChainService, useValue: chain },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(OrgRunRateLimitGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = moduleRef.get(RunsController);
  });

  it('POST /:flowRunId/rerun delegates to RunsRerunService with actorUserId from token', async () => {
    rerun.rerun.mockResolvedValueOnce({ flowRunId: 'fr-new' });
    const out = await controller.rerunRun('org-1', 'fr-orig', { inputs: { o: 1 } }, { sub: 'user-1' } as unknown as RequestUser);
    expect(rerun.rerun).toHaveBeenCalledWith('org-1', 'fr-orig', { inputs: { o: 1 } }, 'user-1');
    expect(out).toEqual({ flowRunId: 'fr-new' });
  });

  it('POST /:flowRunId/rerun is guarded by OrgRunRateLimitGuard (SVC-SEC-049/208 — single-run entry point was previously uncapped)', () => {
    const proto = RunsController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const guards = Reflect.getMetadata(GUARDS_METADATA, proto.rerunRun) as unknown[] | undefined;
    expect(guards).toContain(OrgRunRateLimitGuard);
  });

  it('POST /rerun-bulk and POST /flows/:flowId/rerun-failed do NOT carry OrgRunRateLimitGuard directly — RunsBulkRerunService debits N tokens itself, weighted by the actual resolved run count; stacking this guard on top would double-debit (1 here + N there)', () => {
    const proto = RunsController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    expect((Reflect.getMetadata(GUARDS_METADATA, proto.rerunBulk) as unknown[] | undefined) ?? []).not.toContain(OrgRunRateLimitGuard);
    expect((Reflect.getMetadata(GUARDS_METADATA, proto.rerunFailed) as unknown[] | undefined) ?? []).not.toContain(OrgRunRateLimitGuard);
  });

  it('POST /:flowRunId/cancel delegates to RunsCancelService', async () => {
    cancel.cancel.mockResolvedValueOnce({ flowRunId: 'fr-1', status: RunStatusENUM.CANCELLED });
    const out = await controller.cancelRun('org-1', 'fr-1');
    expect(cancel.cancel).toHaveBeenCalledWith('org-1', 'fr-1');
    expect(out).toEqual({ flowRunId: 'fr-1', status: RunStatusENUM.CANCELLED });
  });

  it('GET /:flowRunId delegates to RunsQueryService.get with includeRerunOptions opted in (REST contract unchanged from before the opt-in gate)', async () => {
    const row = {
      flowRunId: 'fr-1',
      status: RunStatusENUM.SUCCEEDED,
    } as FlowRun;
    query.get.mockResolvedValueOnce(row);
    const out = await controller.get('org-1', 'fr-1');
    expect(query.get).toHaveBeenCalledWith('org-1', 'fr-1', { includeRerunOptions: true });
    expect(out).toBe(row);
  });

  it('GET / delegates to RunsQueryService.list with the parsed query', async () => {
    query.list.mockResolvedValueOnce([]);
    await controller.list('org-1', {
      flowId: 'flow-1',
      status: RunStatusENUM.FAILED,
      exhausted: true,
    });
    expect(query.list).toHaveBeenCalledWith('org-1', {
      flowId: 'flow-1',
      status: RunStatusENUM.FAILED,
      exhausted: true,
    });
  });

  it('GET /flow-filter-options delegates to RunsQueryService.listFlowFilterOptions', async () => {
    const options = [
      { flowId: 'f-1', name: 'Active Flow', deletedAt: null },
      { flowId: 'f-2', name: 'Deleted Flow', deletedAt: new Date('2024-01-15T10:00:00.000Z') },
    ];
    query.listFlowFilterOptions.mockResolvedValueOnce(options);
    const result = await controller.listFlowFilterOptions('org-1');
    expect(query.listFlowFilterOptions).toHaveBeenCalledWith('org-1');
    expect(result).toBe(options);
  });

  it('GET /flow-filter-options is guarded by FLOW_READ permission', () => {
    const reflector = new Reflector();
    const proto = RunsController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const permissions = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.listFlowFilterOptions);
    expect(permissions).toContain(PermissionENUM.FLOW_READ);
  });

  it('GET /:flowRunId/chain delegates to RunsChainService.getChain', async () => {
    const entries = [{ flowRunId: 'fr-root', status: RunStatusENUM.SUCCEEDED, enqueuedAt: new Date(), finishedAt: new Date(), triggeredBy: 'MANUAL_UI' }];
    chain.getChain.mockResolvedValueOnce(entries);
    const out = await controller.getChain('org-1', 'fr-1');
    expect(chain.getChain).toHaveBeenCalledWith('org-1', 'fr-1');
    expect(out).toBe(entries);
  });

  it('GET /:flowRunId/chain is guarded by FLOW_READ permission', () => {
    const reflector = new Reflector();
    const proto = RunsController.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
    const permissions = reflector.get<PermissionENUM[]>(PERMISSIONS_KEY, proto.getChain);
    expect(permissions).toContain(PermissionENUM.FLOW_READ);
  });
});
