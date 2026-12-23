import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Flow } from '@kineticflux/shared-dto';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformDeletedFlowsController } from './platformDeletedFlows.controller.js';

describe('PlatformDeletedFlowsController', () => {
  let ctrl: PlatformDeletedFlowsController;
  let qb: {
    withDeleted: jest.Mock;
    select: jest.Mock;
    where: jest.Mock;
    andWhere: jest.Mock;
    orderBy: jest.Mock;
    limit: jest.Mock;
    offset: jest.Mock;
    getManyAndCount: jest.Mock;
  };

  beforeEach(async () => {
    qb = {
      withDeleted: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      offset: jest.fn().mockReturnThis(),
      getManyAndCount: jest.fn().mockResolvedValue([[], 0]),
    };
    const flowRepo = { createQueryBuilder: jest.fn().mockReturnValue(qb) };

    const mod = await Test.createTestingModule({
      controllers: [PlatformDeletedFlowsController],
      providers: [{ provide: getRepositoryToken(Flow, 'read'), useValue: flowRepo }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();

    ctrl = mod.get(PlatformDeletedFlowsController);
  });

  it('applies the org predicate in the WHERE clause', async () => {
    const orgId = '11111111-1111-1111-1111-111111111111';
    await ctrl.listDeleted(orgId, {});
    // f.organizationId = :orgId must be present to prevent cross-org leakage
    expect(qb.where).toHaveBeenCalledWith('f.organizationId = :orgId', { orgId });
  });

  it('applies the IS NOT NULL filter for deletedDate', async () => {
    await ctrl.listDeleted('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', {});
    expect(qb.andWhere).toHaveBeenCalledWith('f.deletedDate IS NOT NULL');
    // Hidden after a test of a template, and deleted by nobody. (svc-109-01)
    expect(qb.andWhere).toHaveBeenCalledWith('f.isEphemeralTestRun = false');
  });

  it('defaults limit to 25 and offset to 0', async () => {
    await ctrl.listDeleted('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', {});
    expect(qb.limit).toHaveBeenCalledWith(25);
    expect(qb.offset).toHaveBeenCalledWith(0);
  });

  it('respects caller-supplied limit and offset', async () => {
    await ctrl.listDeleted('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', { limit: 10, offset: 5 });
    expect(qb.limit).toHaveBeenCalledWith(10);
    expect(qb.offset).toHaveBeenCalledWith(5);
  });

  it('returns the correct list envelope shape', async () => {
    const deletedDate = new Date('2024-01-01T00:00:00.000Z');
    const mockFlow = {
      flowId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      name: 'my-flow',
      standardFields: { deletedDate },
      deletedByUserId: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    };
    qb.getManyAndCount.mockResolvedValue([[mockFlow], 1]);

    const result = await ctrl.listDeleted('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', {});

    expect(result.total).toBe(1);
    expect(result.limit).toBe(25);
    expect(result.offset).toBe(0);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].flowId).toBe(mockFlow.flowId);
    expect(result.items[0].name).toBe(mockFlow.name);
    expect(result.items[0].deletedAt).toBe(deletedDate.toISOString());
    expect(result.items[0].deletedByUserId).toBe(mockFlow.deletedByUserId);
  });

  it('surfaces null deletedByUserId', async () => {
    const mockFlow = {
      flowId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
      name: 'orphan-flow',
      standardFields: { deletedDate: new Date() },
      deletedByUserId: null,
    };
    qb.getManyAndCount.mockResolvedValue([[mockFlow], 1]);

    const result = await ctrl.listDeleted('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', {});
    expect(result.items[0].deletedByUserId).toBeNull();
  });
});
