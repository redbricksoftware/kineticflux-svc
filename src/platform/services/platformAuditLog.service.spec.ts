import { EntityManager, Repository } from 'typeorm';
import { PlatformAuditLog } from '@kineticflux/shared-dto';
import { PlatformAuditLogService } from './platformAuditLog.service.js';
import { withImpersonationContext } from '../helpers/impersonationContext.als.js';

describe('PlatformAuditLogService', () => {
  let svc: PlatformAuditLogService;
  let writeRepo: jest.Mocked<Pick<Repository<PlatformAuditLog>, 'save'>>;
  let readRepo: jest.Mocked<Pick<Repository<PlatformAuditLog>, 'createQueryBuilder'>>;

  beforeEach(() => {
    writeRepo = { save: jest.fn().mockImplementation((x: Partial<PlatformAuditLog>) => Promise.resolve({ ...x, id: 'gen' })) };
    readRepo = { createQueryBuilder: jest.fn() };
    svc = new PlatformAuditLogService(writeRepo, readRepo);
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
      await svc.auditPlatformAction({ actorUserId: 'u1', actorRole: 'SUPER_ADMIN', action: 'platform.test' }, mgr);
      expect(mgrSave).toHaveBeenCalled();
      expect(writeRepo.save).not.toHaveBeenCalled();
    });

    it('defaults nullable fields to null', async () => {
      await svc.auditPlatformAction({ actorUserId: 'u1', actorRole: 'PLATFORM_ADMIN', action: 'platform.test' });
      expect(writeRepo.save).toHaveBeenCalledWith(expect.objectContaining({ targetOrgId: null, targetResourceType: null, targetResourceId: null, metadata: null }));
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
      readRepo.createQueryBuilder.mockReturnValue(qb);
      const result = await svc.listAuditLog({ limit: 20 });
      expect(qb.orderBy).toHaveBeenCalledWith(expect.stringContaining('createdAt'), 'DESC');
      expect(qb.limit).toHaveBeenCalledWith(21);
      expect(result).toEqual({ items: [], nextCursor: null });
    });

    it('filters by impersonationSessionId when provided', async () => {
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      };
      readRepo.createQueryBuilder.mockReturnValue(qb);
      await svc.listAuditLog({ limit: 20, impersonationSessionId: 'sess-abc' });
      expect(qb.andWhere).toHaveBeenCalledWith('a.impersonationSessionId = :sid', { sid: 'sess-abc' });
    });

    it('omits the impersonationSessionId predicate when not provided', async () => {
      const qb = {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      };
      readRepo.createQueryBuilder.mockReturnValue(qb);
      await svc.listAuditLog({ limit: 20 });
      const sidCalls = qb.andWhere.mock.calls.filter(([sql]) => typeof sql === 'string' && sql.includes('impersonationSessionId'));
      expect(sidCalls).toHaveLength(0);
    });
  });

  describe('auditPlatformAction — impersonation tagging', () => {
    it('uses an explicit impersonationSessionId when provided', async () => {
      await svc.auditPlatformAction({
        actorUserId: 'a1',
        actorRole: 'PLATFORM_ADMIN',
        action: 'platform.test',
        impersonationSessionId: 'sess-explicit',
      });
      expect(writeRepo.save.mock.calls.pop()[0].impersonationSessionId).toBe('sess-explicit');
    });

    it('falls back to ALS when not provided', async () => {
      await withImpersonationContext({ sessionId: 'sess-als', adminUserId: 'a1', effectiveUserId: 'u1', effectiveOrgId: 'o1' }, async () => svc.auditPlatformAction({ actorUserId: 'a1', actorRole: 'PLATFORM_ADMIN', action: 'platform.test' }));
      expect(writeRepo.save.mock.calls.pop()[0].impersonationSessionId).toBe('sess-als');
    });

    it('persists null when neither explicit nor ALS', async () => {
      await svc.auditPlatformAction({ actorUserId: 'a1', actorRole: 'PLATFORM_ADMIN', action: 'platform.test' });
      expect(writeRepo.save.mock.calls.pop()[0].impersonationSessionId).toBeNull();
    });
  });
});
