import { Test } from '@nestjs/testing';
import type { PlatformRequest } from '../helpers/platformRequest.js';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformLookupController } from './platformLookup.controller.js';
import { PlatformLookupService } from '../services/platformLookup.service.js';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { assertControllerGuardMetadata } from '../../../test-support/assertControllerGuardMetadata.js';

describe('PlatformLookupController — authz wiring (SVC-TEST-117)', () => {
  // PLATFORM_IMPERSONATE (not PLATFORM_ADMIN) — this endpoint backs the
  // impersonation target-picker UI, not general platform oversight.
  it('carries the platform guard trio and requires PLATFORM_IMPERSONATE (class-level)', () => {
    assertControllerGuardMetadata({
      controllerClass: PlatformLookupController,
      expectedGuards: [AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard],
      classPermissions: [PermissionENUM.PLATFORM_IMPERSONATE],
    });
  });
});

describe('PlatformLookupController', () => {
  let ctrl: PlatformLookupController;
  let svc: {
    lookupUsers: jest.Mock;
    lookupOrganizations: jest.Mock;
    lookupUserMemberships: jest.Mock;
  };
  let audit: { auditPlatformAction: jest.Mock };

  beforeEach(async () => {
    svc = {
      lookupUsers: jest.fn().mockResolvedValue({ items: [] }),
      lookupOrganizations: jest.fn().mockResolvedValue({ items: [] }),
      lookupUserMemberships: jest.fn().mockResolvedValue({ items: [] }),
    };
    audit = { auditPlatformAction: jest.fn().mockResolvedValue(undefined) };
    const mod = await Test.createTestingModule({
      controllers: [PlatformLookupController],
      providers: [
        { provide: PlatformLookupService, useValue: svc },
        { provide: PlatformAuditLogService, useValue: audit },
      ],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = mod.get(PlatformLookupController);
  });

  function fakeReq(extra?: Record<string, unknown>): PlatformRequest {
    return { user: { sub: 'admin-1' }, platformRole: 'PLATFORM_ADMIN', ...extra } as unknown as PlatformRequest;
  }

  it('forwards lookupUsers params and audits the call', async () => {
    svc.lookupUsers.mockResolvedValueOnce({
      items: [{ userId: 'u', emailOrUserName: 'al@x.test', name: 'Al', primaryOrgId: null, primaryOrgName: null, orgMembershipCount: 0 }],
    });

    const out = await ctrl.lookupUsers('al', '5', fakeReq());

    expect(svc.lookupUsers).toHaveBeenCalledWith('al', 5);
    expect(audit.auditPlatformAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'platform.impersonation.lookup.users',
        actorUserId: 'admin-1',
        actorRole: 'PLATFORM_ADMIN',
        targetOrgId: null,
        metadata: expect.objectContaining({ q: 'al', resultCount: 1 }) as Record<string, unknown>,
      }),
    );
    expect(out.items).toHaveLength(1);
  });

  it('forwards lookupOrganizations params and audits the call', async () => {
    await ctrl.lookupOrgs('acme', undefined, fakeReq());

    expect(svc.lookupOrganizations).toHaveBeenCalledWith('acme', undefined);
    expect(audit.auditPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'platform.impersonation.lookup.organizations' }));
  });

  it('forwards listUserMemberships and audits the call', async () => {
    await ctrl.listUserMemberships('00000000-0000-0000-0000-000000000001', fakeReq());

    expect(svc.lookupUserMemberships).toHaveBeenCalledWith('00000000-0000-0000-0000-000000000001');
    expect(audit.auditPlatformAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'platform.impersonation.lookup.userMemberships',
        metadata: expect.objectContaining({ userId: '00000000-0000-0000-0000-000000000001' }) as Record<string, unknown>,
      }),
    );
  });

  it('still returns results when the audit write fails', async () => {
    audit.auditPlatformAction.mockRejectedValueOnce(new Error('audit down'));
    await expect(ctrl.lookupUsers('al', undefined, fakeReq())).resolves.toEqual({ items: [] });
  });
});
