import { EntityManager, Repository } from 'typeorm';
import { PlatformAuditLog } from '@kineticflux/shared-dto';
import { PlatformAuditLogService } from './platformAuditLog.service';

describe('PlatformAuditLogService', () => {
  let svc: PlatformAuditLogService;
  let writeRepo: jest.Mocked<Pick<Repository<PlatformAuditLog>, 'save'>>;
  let readRepo: jest.Mocked<Pick<Repository<PlatformAuditLog>, 'createQueryBuilder'>>;

  beforeEach(() => {
    writeRepo = { save: jest.fn().mockImplementation(async (x) => ({ ...x, id: 'gen' })) };
    readRepo = { createQueryBuilder: jest.fn() };
    svc = new PlatformAuditLogService(writeRepo as unknown as Repository<PlatformAuditLog>, readRepo as unknown as Repository<PlatformAuditLog>);
  });

  describe('auditPlatformAction', () => {
    it('writes a row with all fields set', async () => {
      await svc.auditPlatformAction({
        actorUserId: 'u1',
        actorRole: 'PLATFORM_ADMIN',
        action: 'platform.externalOrgId.updated',
        targetOrgId: 'org1',
        targetResourceType: 'organization',
        targetResourceId: 'org1',
        metadata: { from: null, to: 'ACME-001' },
      });
      expect(writeRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: 'u1',
          actorRole: 'PLATFORM_ADMIN',
          action: 'platform.externalOrgId.updated',
          targetOrgId: 'org1',
          targetResourceType: 'organization',
          targetResourceId: 'org1',
          metadata: { from: null, to: 'ACME-001' },
        }),
      );
    });

    it('uses the provided EntityManager when given', async () => {
      const mgrSave = jest.fn().mockResolvedValue({ id: 'gen' });
      const mgr = { save: mgrSave } as unknown as EntityManager;
      await svc.auditPlatformAction(
        { actorUserId: 'u1', actorRole: 'SUPER_ADMIN', action: 'platform.test' },
        mgr,
      );
      expect(mgrSave).toHaveBeenCalled();
      expect(writeRepo.save).not.toHaveBeenCalled();
    });

    it('defaults nullable fields to null', async () => {
      await svc.auditPlatformAction({ actorUserId: 'u1', actorRole: 'PLATFORM_ADMIN', action: 'platform.test' });
      expect(writeRepo.save).toHaveBeenCalledWith(
        expect.objectContaining({ targetOrgId: null, targetResourceType: null, targetResourceId: null, metadata: null }),
      );
    });
  });

  describe('listAuditLog', () => {
    it('builds a cursor-paginated query ordered by createdAt DESC', async () => {
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      };
      readRepo.createQueryBuilder.mockReturnValue(qb as never);
      const result = await svc.listAuditLog({ limit: 20 });
      expect(qb.orderBy).toHaveBeenCalledWith(expect.stringContaining('createdAt'), 'DESC');
      expect(qb.limit).toHaveBeenCalledWith(21);
      expect(result).toEqual({ items: [], nextCursor: null });
    });
  });
});
