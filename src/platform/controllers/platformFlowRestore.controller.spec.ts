import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { PlatformFlowRestoreController } from './platformFlowRestore.controller.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const FLOW_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const ACTOR = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const DELETED_AT = new Date('2026-01-01T00:00:00.000Z');

const fakeReq = { user: { sub: ACTOR }, platformRole: 'PLATFORM_ADMIN' } as unknown as PlatformRequest;

// N3: soft-delete is StandardFields.deletedDate (embedded).
function buildFlow(overrides: { deletedDate?: Date | null; deletedByUserId?: string | null } = {}): Flow {
  return {
    flowId: FLOW_ID,
    organizationId: ORG,
    name: 'Test Flow',
    deletedByUserId: overrides.deletedByUserId ?? ACTOR,
    standardFields: { deletedDate: overrides.deletedDate === undefined ? DELETED_AT : overrides.deletedDate },
  } as unknown as Flow;
}

function buildQb(result: Flow | null) {
  return {
    withDeleted: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(result),
  };
}

describe('PlatformFlowRestoreController', () => {
  let ctrl: PlatformFlowRestoreController;
  let flowReadQb: ReturnType<typeof buildQb>;
  const flowReadRepo = { createQueryBuilder: jest.fn() };
  const flowWriteRepo = { update: jest.fn(), restore: jest.fn() };
  const events = { emit: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();

    const mod = await Test.createTestingModule({
      controllers: [PlatformFlowRestoreController],
      providers: [
        { provide: getRepositoryToken(Flow, 'read'), useValue: flowReadRepo },
        { provide: getRepositoryToken(Flow), useValue: flowWriteRepo },
        { provide: KFEventEmitterV2, useValue: events },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    ctrl = mod.get(PlatformFlowRestoreController);
  });

  it('restores a soft-deleted flow', async () => {
    const deletedFlow = buildFlow({ deletedDate: DELETED_AT });
    const restoredFlow = buildFlow({ deletedDate: null, deletedByUserId: null });

    flowReadQb = buildQb(deletedFlow);
    const flowReadQb2 = buildQb(restoredFlow);
    flowReadRepo.createQueryBuilder.mockReturnValueOnce(flowReadQb).mockReturnValueOnce(flowReadQb2);

    flowWriteRepo.restore.mockResolvedValue({ affected: 1 });
    flowWriteRepo.update.mockResolvedValue({ affected: 1 });

    const result = await ctrl.restore(ORG, FLOW_ID, fakeReq);

    // N3: restore() clears the @DeleteDateColumn; a follow-up update clears the deleter.
    expect(flowWriteRepo.restore).toHaveBeenCalledWith({ flowId: FLOW_ID, organizationId: ORG });
    expect(flowWriteRepo.update).toHaveBeenCalledWith({ flowId: FLOW_ID, organizationId: ORG }, expect.objectContaining({ deletedByUserId: null }));
    expect(events.emit).toHaveBeenCalledWith('flow.restored', expect.objectContaining({ flowId: FLOW_ID, organizationId: ORG, restoredByUserId: ACTOR }));
    expect(result.standardFields?.deletedDate).toBeNull();
  });

  // SVC-TEST-021: buildQb stubs where/andWhere as pass-throughs, so every prior
  // assertion in this file checks only the WRITE side (restore/update called
  // with {flowId, organizationId}). The controller code IS correctly
  // org-scoped on the read side (withDeleted().where('f.flowId = :flowId',
  // ...).andWhere('f.organizationId = :orgId', ...)) — this was purely a
  // missing test assertion, so a regression dropping the org predicate on
  // either read-side lookup (the pre-restore 404/409 check, or the
  // post-restore refetch) would go unnoticed here. Mirrors
  // platformDeletedFlows.controller.spec.ts's `where`/`andWhere` pin.
  it('scopes BOTH read-side lookups (pre-restore check + post-restore refetch) by flowId AND organizationId', async () => {
    const deletedFlow = buildFlow({ deletedDate: DELETED_AT });
    const restoredFlow = buildFlow({ deletedDate: null, deletedByUserId: null });

    const preRestoreQb = buildQb(deletedFlow);
    const postRestoreQb = buildQb(restoredFlow);
    flowReadRepo.createQueryBuilder.mockReturnValueOnce(preRestoreQb).mockReturnValueOnce(postRestoreQb);

    flowWriteRepo.restore.mockResolvedValue({ affected: 1 });
    flowWriteRepo.update.mockResolvedValue({ affected: 1 });

    await ctrl.restore(ORG, FLOW_ID, fakeReq);

    for (const qb of [preRestoreQb, postRestoreQb]) {
      expect(qb.where).toHaveBeenCalledWith('f.flowId = :flowId', { flowId: FLOW_ID });
      expect(qb.andWhere).toHaveBeenCalledWith('f.organizationId = :orgId', { orgId: ORG });
    }
  });

  it('throws 404 when the flow does not exist', async () => {
    flowReadQb = buildQb(null);
    flowReadRepo.createQueryBuilder.mockReturnValue(flowReadQb);

    await expect(ctrl.restore(ORG, FLOW_ID, fakeReq)).rejects.toThrow(NotFoundException);
    expect(flowWriteRepo.update).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('throws 409 when the flow is not soft-deleted', async () => {
    const activeFlow = buildFlow({ deletedDate: null, deletedByUserId: null });
    flowReadQb = buildQb(activeFlow);
    flowReadRepo.createQueryBuilder.mockReturnValue(flowReadQb);

    await expect(ctrl.restore(ORG, FLOW_ID, fakeReq)).rejects.toThrow(ConflictException);
    expect(flowWriteRepo.update).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });
});
