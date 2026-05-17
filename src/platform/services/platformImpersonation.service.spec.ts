import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ImpersonationSession, Organization, RoleMembership, User } from '@kineticflux/shared-dto';
import { PlatformImpersonationService } from './platformImpersonation.service';
import { PlatformAuditLogService } from './platformAuditLog.service';

const ADMIN = 'admin-id';
const TARGET = 'target-id';
const ORG = 'org-id';

function makeRepos() {
  return {
    sessionsWriter: {
      update: jest.fn().mockResolvedValue({}),
      save: jest.fn().mockImplementation(async (r) => ({ ...r, id: 'sess-id' })),
    },
    sessionsReader: { createQueryBuilder: jest.fn() },
    users: { findOne: jest.fn() },
    memberships: { findOne: jest.fn() },
    orgs: { findOne: jest.fn() },
    audit: { auditPlatformAction: jest.fn().mockResolvedValue(undefined) },
  };
}

async function build(deps: ReturnType<typeof makeRepos>): Promise<PlatformImpersonationService> {
  const mod = await Test.createTestingModule({
    providers: [
      PlatformImpersonationService,
      { provide: getRepositoryToken(ImpersonationSession),         useValue: deps.sessionsWriter },
      { provide: getRepositoryToken(ImpersonationSession, 'read'), useValue: deps.sessionsReader },
      { provide: getRepositoryToken(User, 'read'),                 useValue: deps.users },
      { provide: getRepositoryToken(RoleMembership, 'read'),       useValue: deps.memberships },
      { provide: getRepositoryToken(Organization, 'read'),         useValue: deps.orgs },
      { provide: PlatformAuditLogService,                          useValue: deps.audit },
    ],
  }).compile();
  return mod.get(PlatformImpersonationService);
}

describe('PlatformImpersonationService.start', () => {
  it('404s when target user not found', async () => {
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce(null);
    const svc = await build(deps);
    await expect(svc.start({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' }))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it('403s when target user is a platform admin', async () => {
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce({ userId: TARGET, emailOrUserName: 't@t', name: 'T' });
    deps.memberships.findOne
      .mockResolvedValueOnce({ // platform-admin check (org=NULL)
        userId: TARGET,
        organizationId: null,
        role: { roleENUM: 'PLATFORM_ADMIN' },
      });
    const svc = await build(deps);
    await expect(svc.start({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' }))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('400s when target user has no active membership in target org', async () => {
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce({ userId: TARGET, emailOrUserName: 't@t', name: 'T' });
    deps.memberships.findOne
      .mockResolvedValueOnce(null) // platform-admin check returns no row
      .mockResolvedValueOnce(null); // org-membership check returns no row
    const svc = await build(deps);
    await expect(svc.start({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' }))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it('revokes any prior active session for this admin and creates a new one', async () => {
    const deps = makeRepos();
    deps.users.findOne.mockResolvedValueOnce({ userId: TARGET, emailOrUserName: 't@t', name: 'T' });
    deps.memberships.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ userId: TARGET, organizationId: ORG, isActive: true });
    deps.orgs.findOne.mockResolvedValueOnce({ organizationId: ORG, name: 'Acme', externalOrgId: 'ACME' });
    const svc = await build(deps);

    const out = await svc.start({ adminUserId: ADMIN, adminRole: 'PLATFORM_ADMIN', targetUserId: TARGET, targetOrgId: ORG, reason: 'investigating SUP-1234' });

    expect(deps.sessionsWriter.update).toHaveBeenCalledWith(
      expect.objectContaining({ adminUserId: ADMIN }),
      expect.objectContaining({ endReason: 'revoked' }),
    );
    expect(deps.sessionsWriter.save).toHaveBeenCalled();
    expect(out.adminUserId).toBe(ADMIN);
    expect(out.targetUserId).toBe(TARGET);
    expect(out.targetOrgId).toBe(ORG);
    expect(deps.audit.auditPlatformAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: ADMIN,
        action: 'platform.impersonation.started',
        targetOrgId: ORG,
        targetResourceType: 'user',
        targetResourceId: TARGET,
        impersonationSessionId: 'sess-id',
      }),
    );
  });
});
