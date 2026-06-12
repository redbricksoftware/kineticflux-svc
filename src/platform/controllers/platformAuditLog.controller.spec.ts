import { Test } from '@nestjs/testing';
import { AccessTokenGuard } from '../../auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from '../../auth/guards/permissionsREST.guard.js';
import { PlatformAdminGuard } from '../guards/platformAdmin.guard.js';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import { PlatformAuditLogController } from './platformAuditLog.controller.js';

describe('PlatformAuditLogController', () => {
  let ctrl: PlatformAuditLogController;
  const svc = { listAuditLog: jest.fn() };
  const fakeReq = { user: { sub: 'u1' }, platformRole: 'PLATFORM_ADMIN' } as unknown as Parameters<PlatformAuditLogController['list']>[1];

  beforeEach(async () => {
    svc.listAuditLog.mockReset();
    const mod = await Test.createTestingModule({
      controllers: [PlatformAuditLogController],
      providers: [{ provide: PlatformAuditLogService, useValue: svc }],
    })
      .overrideGuard(AccessTokenGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PermissionsRESTGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(PlatformAdminGuard)
      .useValue({ canActivate: () => true })
      .compile();
    ctrl = mod.get(PlatformAuditLogController);
  });

  it('GET /platform/audit-log passes defaults to the service', async () => {
    svc.listAuditLog.mockResolvedValue({ items: [], nextCursor: null });
    await ctrl.list({}, fakeReq);
    // svc-23-F5: impersonationSessionId must be explicitly included in the
    // expected args; omitting it meant the pass-through was never actually
    // asserted (jest treats absent === undefined, masking regressions).
    expect(svc.listAuditLog).toHaveBeenCalledWith({ limit: 50, cursor: null, actorUserId: undefined, targetOrgId: undefined, action: undefined, impersonationSessionId: undefined });
  });

  it('GET /platform/audit-log applies filters', async () => {
    svc.listAuditLog.mockResolvedValue({ items: [], nextCursor: null });
    await ctrl.list({ limit: 25, cursor: 'c1', actorUserId: 'u9', targetOrgId: 'o9', action: 'platform.foo' }, fakeReq);
    expect(svc.listAuditLog).toHaveBeenCalledWith({ limit: 25, cursor: 'c1', actorUserId: 'u9', targetOrgId: 'o9', action: 'platform.foo', impersonationSessionId: undefined });
  });

  it('forwards impersonationSessionId filter to the service (svc-23-F5)', async () => {
    svc.listAuditLog.mockResolvedValue({ items: [], nextCursor: null });
    const sessionId = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
    await ctrl.list({ impersonationSessionId: sessionId }, fakeReq);
    expect(svc.listAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ impersonationSessionId: sessionId }),
    );
  });
});
