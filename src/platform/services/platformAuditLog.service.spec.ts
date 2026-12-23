import { EntityManager, Repository } from 'typeorm';
import { PlatformAuditLog } from '@kineticflux/shared-dto';
import { PlatformAuditLogService } from './platformAuditLog.service.js';
import { withImpersonationContext } from '../helpers/impersonationContext.als.js';

// Local type for the chainable QB mock used by listAuditLog tests.
// jest.Mock (no generics) is used so jest.fn().mockReturnThis() assignments type-check cleanly.
interface AuditQbMock {
  where: jest.Mock;
  andWhere: jest.Mock;
  orderBy: jest.Mock;
  addOrderBy: jest.Mock;
  limit: jest.Mock;
  addSelect: jest.Mock;
  getRawAndEntities: jest.Mock;
}

describe('PlatformAuditLogService', () => {
  let svc: PlatformAuditLogService;
  let writeRepo: jest.Mocked<Pick<Repository<PlatformAuditLog>, 'save'>>;
  let readRepo: jest.Mocked<Pick<Repository<PlatformAuditLog>, 'createQueryBuilder'>>;

  beforeEach(() => {
    writeRepo = { save: jest.fn().mockImplementation((x: Partial<PlatformAuditLog>) => Promise.resolve({ ...x, id: 'gen' })) };
    readRepo = { createQueryBuilder: jest.fn() };
    // P1: cast Pick mocks to full Repository at the constructor seam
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
    function makeAuditQb(rows: unknown[] = []): AuditQbMock {
      return {
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        limit: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        getRawAndEntities: jest.fn().mockResolvedValue({ entities: rows, raw: rows.map((r) => ({ cursorAt: (r as { createdAt: Date }).createdAt.toISOString() })) }),
      };
    }

    it('builds a cursor-paginated query ordered by createdAt DESC with id tiebreaker', async () => {
      const qb = makeAuditQb();
      readRepo.createQueryBuilder.mockReturnValue(qb as unknown as ReturnType<Repository<PlatformAuditLog>['createQueryBuilder']>);
      const result = await svc.listAuditLog({ limit: 20 });
      expect(qb.orderBy).toHaveBeenCalledWith(expect.stringContaining('createdAt'), 'DESC');
      expect(qb.addOrderBy).toHaveBeenCalledWith('a.id', 'DESC');
      expect(qb.limit).toHaveBeenCalledWith(21);
      expect(result).toEqual({ items: [], nextCursor: null });
    });

    it('applies composite (createdAt, id) cursor when provided', async () => {
      const qb = makeAuditQb();
      readRepo.createQueryBuilder.mockReturnValue(qb as unknown as ReturnType<Repository<PlatformAuditLog>['createQueryBuilder']>);
      // Encode a valid cursor manually.
      const cursorPayload = Buffer.from(JSON.stringify({ t: '2026-05-01T00:00:00.000Z', i: 'test-uuid' })).toString('base64url');
      await svc.listAuditLog({ limit: 20, cursor: cursorPayload });
      // The andWhere call must use the composite keyset pattern.
      const compositeCalls = (qb.andWhere.mock.calls as Array<[string, Record<string, unknown>]>).filter(([sql]) => typeof sql === 'string' && sql.includes('createdAt') && sql.includes('a.id'));
      expect(compositeCalls.length).toBeGreaterThanOrEqual(1);
      const [sql] = compositeCalls[0];
      expect(sql).toContain('timestamptz');
    });

    it('ignores a malformed cursor gracefully (does not apply predicate)', async () => {
      const qb = makeAuditQb();
      readRepo.createQueryBuilder.mockReturnValue(qb as unknown as ReturnType<Repository<PlatformAuditLog>['createQueryBuilder']>);
      await svc.listAuditLog({ limit: 20, cursor: 'not-valid-base64url-json' });
      // No andWhere call for createdAt — malformed cursor is skipped.
      const cursorCalls = (qb.andWhere.mock.calls as Array<[string, unknown]>).filter(([sql]) => typeof sql === 'string' && sql.includes('createdAt'));
      expect(cursorCalls).toHaveLength(0);
    });

    it('emits a composite (createdAt, id) nextCursor when hasMore', async () => {
      const now = new Date('2026-05-01T00:00:00.000Z');
      const rows = Array.from({ length: 21 }, (_, i) => ({
        id: `id-${i}`,
        createdAt: new Date(now.getTime() + i),
        actorUserId: 'u1',
        actorRole: 'PLATFORM_ADMIN' as const,
        action: 'flow.created',
        targetOrgId: null,
        targetResourceType: null,
        targetResourceId: null,
        metadata: null,
        impersonationSessionId: null,
      }));
      const qb = makeAuditQb(rows);
      readRepo.createQueryBuilder.mockReturnValue(qb as unknown as ReturnType<Repository<PlatformAuditLog>['createQueryBuilder']>);
      const result = await svc.listAuditLog({ limit: 20 });
      expect(result.items).toHaveLength(20);
      // nextCursor must be a non-empty base64url string that decodes to {t, i}.
      expect(result.nextCursor).toBeTruthy();
      const decoded = JSON.parse(Buffer.from(result.nextCursor!, 'base64url').toString('utf8')) as Record<string, unknown>;
      expect(typeof decoded['t']).toBe('string');
      expect(decoded['i']).toBe('id-19');
    });

    it('filters by impersonationSessionId when provided', async () => {
      const qb = makeAuditQb();
      readRepo.createQueryBuilder.mockReturnValue(qb as unknown as ReturnType<Repository<PlatformAuditLog>['createQueryBuilder']>);
      await svc.listAuditLog({ limit: 20, impersonationSessionId: 'sess-abc' });
      expect(qb.andWhere).toHaveBeenCalledWith('a.impersonationSessionId = :sid', { sid: 'sess-abc' });
    });

    it('omits the impersonationSessionId predicate when not provided', async () => {
      const qb = makeAuditQb();
      readRepo.createQueryBuilder.mockReturnValue(qb as unknown as ReturnType<Repository<PlatformAuditLog>['createQueryBuilder']>);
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
      // P4: narrow via typed cast on the captured call args tuple
      const [savedRow] = writeRepo.save.mock.calls.pop() as [Partial<PlatformAuditLog>];
      expect(savedRow.impersonationSessionId).toBe('sess-explicit');
    });

    it('falls back to ALS when not provided', async () => {
      await withImpersonationContext({ sessionId: 'sess-als', adminUserId: 'a1', effectiveUserId: 'u1', effectiveOrgId: 'o1' }, async () => svc.auditPlatformAction({ actorUserId: 'a1', actorRole: 'PLATFORM_ADMIN', action: 'platform.test' }));
      const [savedRow] = writeRepo.save.mock.calls.pop() as [Partial<PlatformAuditLog>];
      expect(savedRow.impersonationSessionId).toBe('sess-als');
    });

    it('persists null when neither explicit nor ALS', async () => {
      await svc.auditPlatformAction({ actorUserId: 'a1', actorRole: 'PLATFORM_ADMIN', action: 'platform.test' });
      const [savedRow] = writeRepo.save.mock.calls.pop() as [Partial<PlatformAuditLog>];
      expect(savedRow.impersonationSessionId).toBeNull();
    });
  });
});
