import { Test } from '@nestjs/testing';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformSearchController } from './platformSearch.controller.js';
import { PlatformSearchService } from '../services/platformSearch.service.js';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import { assertControllerGuardMetadata } from '../../../test-support/assertControllerGuardMetadata.js';

describe('PlatformSearchController — authz wiring (SVC-TEST-117)', () => {
  it('carries the platform guard trio and requires PLATFORM_ADMIN (class-level)', () => {
    assertControllerGuardMetadata({
      controllerClass: PlatformSearchController,
      expectedGuards: [AccessTokenGuard, PermissionsRESTGuard, PlatformAdminGuard],
      classPermissions: [PermissionENUM.PLATFORM_ADMIN],
    });
  });
});

describe('PlatformSearchController', () => {
  let ctrl: PlatformSearchController;
  let svc: { search: jest.Mock };
  let audit: { auditPlatformAction: jest.Mock };

  beforeEach(async () => {
    svc = { search: jest.fn().mockResolvedValue({ items: [], nextCursor: null, interpretedAs: 'free-text' }) };
    audit = { auditPlatformAction: jest.fn().mockResolvedValue(undefined) };
    const mod = await Test.createTestingModule({
      controllers: [PlatformSearchController],
      providers: [
        { provide: PlatformSearchService, useValue: svc },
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
    ctrl = mod.get(PlatformSearchController);
  });

  it('writes an audit row on every search', async () => {
    await ctrl.search('acme', undefined, { user: { sub: 'u1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as Parameters<PlatformSearchController['search']>[2]);
    expect(audit.auditPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'platform.search.executed' }));
  });

  it('degrades quietly if audit-write fails', async () => {
    audit.auditPlatformAction.mockRejectedValueOnce(new Error('audit down'));
    await expect(ctrl.search('acme', undefined, { user: { sub: 'u1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as Parameters<PlatformSearchController['search']>[2])).resolves.toBeDefined();
  });

  it('threads req.platformRole into the audit row instead of hard-coded PLATFORM_ADMIN (svc-24-F1)', async () => {
    // A SUPER_ADMIN performing a cross-org search must be recorded accurately.
    await ctrl.search('acme', undefined, { user: { sub: 'u2' }, platformRole: 'SUPER_ADMIN' } as unknown as Parameters<PlatformSearchController['search']>[2]);
    expect(audit.auditPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ actorRole: 'SUPER_ADMIN', actorUserId: 'u2' }));
  });
});
