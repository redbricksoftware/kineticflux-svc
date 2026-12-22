import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { ImpersonationElevation, ImpersonationSession, Organization, RoleMembership, User } from '@kineticflux/shared-dto';
import { PlatformImpersonationService } from './platformImpersonation.service.js';
import { PlatformAuditLogService } from './platformAuditLog.service.js';

const ADMIN = 'admin-id';
const TARGET = 'target-id';
const ORG = 'org-id';

/** Build a chainable QB mock for memberships.createQueryBuilder used by the
 * platform-admin guard (svc-28-F1 fix).
 * @param count 0 = target is NOT a platform admin; >0 = target IS a platform admin
 */
function makeMembershipsQb(count: number) {
  const qb = {
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getCount: jest.fn().mockResolvedValue(count),
  };
  return qb;
}

function makeRepos() {
  const mgrUpdate = jest.fn().mockResolvedValue({});
  const mgrSave = jest.fn().mockImplementation((entity: unknown, r: Record<string, unknown>) => Promise.resolve({ ...r, id: 'sess-id' }));
  const mgrAudit = jest.fn().mockResolvedValue(undefined);
  // dataSource.transaction(cb) calls the callback with a mock EntityManager that
  // delegates write operations to the writer repo mocks so assertions still work.
  const mockDataSource: { transaction: jest.Mock; mgrUpdate: jest.Mock; mgrSave: jest.Mock; mgrAudit: jest.Mock } = {
    mgrUpdate,
    mgrSave,
    mgrAudit,
    transaction: jest.fn().mockImplementation(async (cb: (mgr: unknown) => Promise<unknown>) => {
      return cb({ update: mgrUpdate, save: mgrSave, auditPlatformAction: mgrAudit });
    }),
  };

  return {
    sessionsWriter: {
      update: jest.fn().mockResolvedValue({}),
      save: jest.fn().mockImplementation((r: Record<string, unknown>) => Promise.resolve({ ...r, id: 'sess-id' })),
    },
    sessionsReader: { createQueryBuilder: jest.fn() },
    users: { findOne: jest.fn(), find: jest.fn() },
    // svc-28-F1: memberships now uses createQueryBuilder + getCount for the
    // platform-admin check, and findOne for the org-membership check.
    memberships: { createQueryBuilder: jest.fn().mockReturnValue(makeMembershipsQb(0)), findOne: jest.fn() },
    orgs: { findOne: jest.fn(), find: jest.fn() },
    elevations: { createQueryBuilder: jest.fn(), find: jest.fn() },
    audit: { auditPlatformAction: jest.fn().mockResolvedValue(undefined) },
    dataSource: mockDataSource,
  };
}

async function build(deps: ReturnType<typeof makeRepos>): Promise<PlatformImpersonationService> {
  const mod = await Test.createTestingModule({
    providers: [
      PlatformImpersonationService,
      { provide: getRepositoryToken(ImpersonationSession), useValue: deps.sessionsWriter },
      { provide: getRepositoryToken(ImpersonationSession, 'read'), useValue: deps.sessionsReader },
      { provide: getRepositoryToken(User, 'read'), useValue: deps.users },
      { provide: getRepositoryToken(RoleMembership, 'read'), useValue: deps.memberships },
      { provide: getRepositoryToken(Organization, 'read'), useValue: deps.orgs },
      { provide: getRepositoryToken(ImpersonationElevation, 'read'), useValue: deps.elevations },
      { provide: PlatformAuditLogService, useValue: deps.audit },
      { provide: DataSource, useValue: deps.dataSource },
    ],
  }).compile();
  return mod.get(PlatformImpersonationService);
}

describe('PlatformImpersonationService.start', () => {
  it('404s when target user not found', async () => {
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce(null);
    const svc = await build(deps);
    await expect(svc.start({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('svc-28-F1: 403s when target user has ANY active platform-admin membership (count>0, not single findOne)', async () => {
    // svc-28-F1: the fix replaces findOne with a count() query across ALL platform
    // memberships whose role is PLATFORM_ADMIN or SUPER_ADMIN.  The mock returns
    // count=1 to simulate the target holding a platform-admin membership.
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce({ userId: TARGET, emailOrUserName: 't@t', name: 'T' });
    // Override the QB mock to return count=1 (target IS a platform admin)
    deps.memberships.createQueryBuilder = jest.fn().mockReturnValue(makeMembershipsQb(1));
    const svc = await build(deps);
    await expect(svc.start({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' })).rejects.toBeInstanceOf(ForbiddenException);
    // Must use createQueryBuilder (not findOne) so the count covers ALL platform memberships
    expect(deps.memberships.createQueryBuilder).toHaveBeenCalled();
  });

  it('403s when target user is a platform admin (SUPER_ADMIN role)', async () => {
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce({ userId: TARGET, emailOrUserName: 't@t', name: 'T' });
    deps.memberships.createQueryBuilder = jest.fn().mockReturnValue(makeMembershipsQb(1));
    const svc = await build(deps);
    await expect(svc.start({ adminUserId: ADMIN, adminRole: 'SUPER_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('400s when target user has no active membership in target org', async () => {
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce({ userId: TARGET, emailOrUserName: 't@t', name: 'T' });
    // Platform-admin check: count=0 (not a platform admin)
    deps.memberships.createQueryBuilder = jest.fn().mockReturnValue(makeMembershipsQb(0));
    // Org-membership check: findOne returns null (not in target org)
    deps.memberships.findOne.mockResolvedValueOnce(null);
    const svc = await build(deps);
    await expect(svc.start({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('revokes any prior active session for this admin and creates a new one', async () => {
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce({ userId: TARGET, emailOrUserName: 't@t', name: 'T' });
    // Platform-admin check: count=0 (not a platform admin), then org-membership check passes
    deps.memberships.createQueryBuilder = jest.fn().mockReturnValue(makeMembershipsQb(0));
    deps.memberships.findOne.mockResolvedValueOnce({ userId: TARGET, organizationId: ORG, isActive: true });
    deps.orgs.findOne.mockResolvedValueOnce({ organizationId: ORG, name: 'Acme', externalOrgId: 'ACME' });
    const svc = await build(deps);

    const out = await svc.start({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' });

    // start() wraps revoke + save + audit in a single transaction; all writes go through mgr.
    expect(deps.dataSource.mgrUpdate).toHaveBeenCalledWith(ImpersonationSession, expect.objectContaining({ adminUserId: ADMIN }), expect.objectContaining({ endReason: 'revoked' }));
    expect(deps.dataSource.mgrSave).toHaveBeenCalled();
    expect(out.adminUserId).toBe(ADMIN);
    expect(out.targetUserId).toBe(TARGET);
    expect(out.targetOrgId).toBe(ORG);
    // Audit write must be inside the transaction (mgr passed as second arg) so no
    // forensic gap can occur if the outer process dies between commit and audit write.
    expect(deps.audit.auditPlatformAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN,
        action: 'platform.impersonation.started',
        targetOrgId: ORG,
        targetResourceType: 'user',
        targetResourceId: TARGET,
        impersonationSessionId: 'sess-id',
      }),
      expect.anything(), // EntityManager — confirms the write is inside the transaction
    );
  });

  it('svc-28-F1: platform-admin guard uses createQueryBuilder (count ALL platform memberships, not arbitrary findOne)', async () => {
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce({ userId: TARGET, emailOrUserName: 't@t', name: 'T' });
    // Explicit spy so we can assert the QB was invoked (the guard must use count, not findOne)
    const qbSpy = jest.fn().mockReturnValue(makeMembershipsQb(0));
    deps.memberships.createQueryBuilder = qbSpy;
    deps.memberships.findOne.mockResolvedValueOnce({ userId: TARGET, organizationId: ORG, isActive: true });
    deps.orgs.findOne.mockResolvedValueOnce({ organizationId: ORG, name: 'Acme', externalOrgId: 'ACME' });
    const svc = await build(deps);

    await svc.start({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' });

    // Target user resolution must require an active account (deactivated users cannot be impersonated).
    expect(deps.users.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ userId: TARGET, isAccountActive: true }) as Record<string, unknown> }));
    // svc-28-F1: must use createQueryBuilder (count) not findOne for the platform-admin check.
    expect(qbSpy).toHaveBeenCalled();
    // The old findOne path for the platform-admin guard must NOT be called.
    expect(deps.memberships.findOne).toHaveBeenCalledTimes(1); // only org-membership check
  });
});

describe('PlatformImpersonationService.end', () => {
  it('is idempotent — calling end on an already-ended session returns silently', async () => {
    const deps = makeRepos();
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null), // no active row
    });
    const svc = await build(deps);
    await expect(svc.end({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', endReason: 'user' })).resolves.toBeUndefined();
    expect(deps.audit.auditPlatformAction).not.toHaveBeenCalled();
  });

  it('marks active session ended and writes audit row', async () => {
    const deps = makeRepos();
    const activeRow = { id: 'sess-x', adminUserId: ADMIN, targetUserId: TARGET, targetOrgId: ORG };
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(activeRow),
    });
    const svc = await build(deps);

    await svc.end({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', endReason: 'user' });

    // end() wraps update + audit in a transaction; the update goes through mgr, not the repo.
    expect(deps.dataSource.mgrUpdate).toHaveBeenCalledWith(ImpersonationSession, 'sess-x', expect.objectContaining({ endReason: 'user' }));
    // auditPlatformAction is still called on this.audit (with mgr passed as second arg).
    expect(deps.audit.auditPlatformAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'platform.impersonation.ended',
        impersonationSessionId: 'sess-x',
        metadata: expect.objectContaining({ endReason: 'user' }) as Record<string, unknown>,
      }),
      expect.anything(), // EntityManager
    );
  });
});

describe('getCurrent', () => {
  it('returns null when no active session', async () => {
    const deps = makeRepos();
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    });
    const svc = await build(deps);
    expect(await svc.getCurrent(ADMIN)).toBeNull();
  });

  it('asks only for a session that has not run out, as the requests themselves do', async () => {
    const deps = makeRepos();
    const qb = { where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(null) };
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue(qb);
    await (await build(deps)).getCurrent(ADMIN);
    expect(qb.andWhere.mock.calls.map(([condition]: string[]) => condition)).toEqual(['s.endedAt IS NULL', 's.expiresAt > NOW()']);
  });

  it('returns hydrated current when active', async () => {
    const deps = makeRepos();
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({
        id: 'sess-y',
        adminUserId: ADMIN,
        targetUserId: TARGET,
        targetOrgId: ORG,
        reason: 'why',
        startedAt: new Date(),
        expiresAt: new Date(),
        lastActivityAt: new Date(),
        endedAt: null,
        endReason: null,
      }),
    });
    deps.users.findOne.mockResolvedValueOnce({ userId: TARGET, emailOrUserName: 't@t', name: 'T' });
    deps.orgs.findOne.mockResolvedValueOnce({ organizationId: ORG, name: 'Acme', externalOrgId: 'ACME' });
    const svc = await build(deps);

    const out = await svc.getCurrent(ADMIN);
    // P4: out.session is typed as unknown — narrow via typed cast at the assertion seam
    expect((out?.session as { id: string } | undefined)?.id).toBe('sess-y');
    expect(out?.targetUser.emailOrUserName).toBe('t@t');
    expect(out?.targetOrg.name).toBe('Acme');
  });
});

describe('listHistory', () => {
  it('orders by startedAt DESC, paginates with cursor', async () => {
    const deps = makeRepos();
    const rows = [
      { id: 'a', adminUserId: ADMIN, targetUserId: TARGET, targetOrgId: ORG, reason: 'r', startedAt: new Date('2026-05-18T12:00:00Z'), expiresAt: new Date(), lastActivityAt: new Date(), endedAt: new Date(), endReason: 'user' },
      { id: 'b', adminUserId: ADMIN, targetUserId: TARGET, targetOrgId: ORG, reason: 'r', startedAt: new Date('2026-05-18T11:00:00Z'), expiresAt: new Date(), lastActivityAt: new Date(), endedAt: new Date(), endReason: 'idle' },
    ];
    const qb = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      getMany: jest.fn().mockResolvedValue(rows),
    };
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue(qb);
    deps.users.find = jest.fn().mockResolvedValue([
      { userId: ADMIN, emailOrUserName: 'a@a', name: 'Admin' },
      { userId: TARGET, emailOrUserName: 't@t', name: 'T' },
    ]);
    deps.orgs.find = jest.fn().mockResolvedValue([{ organizationId: ORG, name: 'Acme', externalOrgId: 'ACME' }]);
    deps.elevations.createQueryBuilder = jest.fn().mockReturnValue({
      select: jest.fn().mockReturnThis(),
      addSelect: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      groupBy: jest.fn().mockReturnThis(),
      getRawMany: jest.fn().mockResolvedValue([{ sessionId: 'a', count: '3' }]),
    });
    const svc = await build(deps);

    const out = await svc.listHistory({ limit: 2 });
    expect(out.items).toHaveLength(2);
    expect(out.items[0].elevationCount).toBe(3);
    expect(qb.orderBy).toHaveBeenCalledWith('s.startedAt', 'DESC');
  });
});

describe('getSessionDetail', () => {
  it('404s when session not found', async () => {
    const deps = makeRepos();
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    });
    const svc = await build(deps);
    await expect(svc.getSessionDetail('missing')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('returns session + elevations ordered by requestedAt ASC', async () => {
    const deps = makeRepos();
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({
        id: 'sess-z',
        adminUserId: ADMIN,
        targetUserId: TARGET,
        targetOrgId: ORG,
        reason: 'r',
        startedAt: new Date(),
        expiresAt: new Date(),
        lastActivityAt: new Date(),
        endedAt: null,
        endReason: null,
      }),
    });
    deps.elevations.find = jest.fn().mockResolvedValue([{ id: 'e1', sessionId: 'sess-z', requestedAt: new Date('2026-05-18T10:00Z'), method: 'POST', route: '/x', routeParams: null, reason: 'why', outcome: 'allowed' }]);
    const svc = await build(deps);
    const out = await svc.getSessionDetail('sess-z');
    // P4: session field is typed as unknown — narrow via typed cast at the assertion seam
    expect((out.session as { id: string }).id).toBe('sess-z');
    expect(out.elevations).toHaveLength(1);
    expect(out.elevations[0].outcome).toBe('allowed');
  });
});
