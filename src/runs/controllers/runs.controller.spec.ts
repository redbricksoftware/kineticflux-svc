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

  // SVC-TEST-020: rerunBulk/rerunFailed are the two highest-blast-radius
  // endpoints (100- and 500-run fan-out) — the bulkRerun mocks existed but no
  // test ever invoked either method.
  it('POST /rerun-bulk delegates to RunsBulkRerunService.rerunBulk with actorUserId from token', async () => {
    bulkRerun.rerunBulk.mockResolvedValueOnce({ accepted: ['fr-1', 'fr-2'], rejected: [] });
    const out = await controller.rerunBulk('org-1', { flowRunIds: ['fr-1', 'fr-2'] }, { sub: 'user-1' } as unknown as RequestUser);
    expect(bulkRerun.rerunBulk).toHaveBeenCalledWith('org-1', ['fr-1', 'fr-2'], 'user-1');
    expect(out).toEqual({ accepted: ['fr-1', 'fr-2'], rejected: [] });
  });

  describe('POST /flows/:flowId/rerun-failed — default-window date math', () => {
    it('defaults the window to [24h-ago, now] when since/until are omitted', async () => {
      const before = Date.now();
      bulkRerun.rerunFailed.mockResolvedValueOnce({ accepted: [], rejected: [] });

      await controller.rerunFailed('org-1', 'flow-1', {}, { sub: 'user-1' } as unknown as RequestUser);

      const after = Date.now();
      expect(bulkRerun.rerunFailed).toHaveBeenCalledTimes(1);
      const [orgArg, flowArg, sinceArg, untilArg, actorArg] = bulkRerun.rerunFailed.mock.calls[0] as [string, string, Date, Date, string];
      expect(orgArg).toBe('org-1');
      expect(flowArg).toBe('flow-1');
      expect(actorArg).toBe('user-1');
      expect(sinceArg).toBeInstanceOf(Date);
      expect(untilArg).toBeInstanceOf(Date);
      // `until` computed as `new Date()` at request time.
      expect(untilArg.getTime()).toBeGreaterThanOrEqual(before);
      expect(untilArg.getTime()).toBeLessThanOrEqual(after);
      // `since` is exactly 24h before `until` (the documented default window).
      const diffMs = untilArg.getTime() - sinceArg.getTime();
      expect(diffMs).toBeGreaterThan(24 * 60 * 60 * 1000 - 1000);
      expect(diffMs).toBeLessThan(24 * 60 * 60 * 1000 + 1000);
    });

    it('uses the caller-supplied since/until window when both are provided', async () => {
      bulkRerun.rerunFailed.mockResolvedValueOnce({ accepted: [], rejected: [] });

      await controller.rerunFailed('org-1', 'flow-1', { since: '2026-01-01T00:00:00.000Z', until: '2026-01-02T00:00:00.000Z' }, { sub: 'user-1' } as unknown as RequestUser);

      expect(bulkRerun.rerunFailed).toHaveBeenCalledWith('org-1', 'flow-1', new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-02T00:00:00.000Z'), 'user-1', undefined);
    });

    it('mixes an explicit since with a defaulted until', async () => {
      bulkRerun.rerunFailed.mockResolvedValueOnce({ accepted: [], rejected: [] });
      const before = Date.now();

      await controller.rerunFailed('org-1', 'flow-1', { since: '2026-01-01T00:00:00.000Z' }, { sub: 'user-1' } as unknown as RequestUser);

      const after = Date.now();
      const [, , sinceArg, untilArg] = bulkRerun.rerunFailed.mock.calls[0] as [string, string, Date, Date, string];
      expect(sinceArg).toEqual(new Date('2026-01-01T00:00:00.000Z'));
      expect(untilArg.getTime()).toBeGreaterThanOrEqual(before);
      expect(untilArg.getTime()).toBeLessThanOrEqual(after);
    });

    it('returns the service result verbatim', async () => {
      const result = { accepted: ['fr-9'], rejected: [{ flowRunId: 'fr-8', reason: 'not terminal' }] };
      bulkRerun.rerunFailed.mockResolvedValueOnce(result);
      const out = await controller.rerunFailed('org-1', 'flow-1', {}, { sub: 'user-1' } as unknown as RequestUser);
      expect(out).toEqual(result);
    });
  });

  it('POST /:flowRunId/cancel delegates to RunsCancelService', async () => {
    cancel.cancel.mockResolvedValueOnce({ flowRunId: 'fr-1', status: RunStatusENUM.CANCELLED });
    const out = await controller.cancelRun('org-1', 'fr-1', { sub: 'user-1' } as unknown as RequestUser);
    expect(cancel.cancel).toHaveBeenCalledWith('org-1', 'fr-1', 'user-1');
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
