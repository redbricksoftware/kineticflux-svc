import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { getRepositoryToken } from '@nestjs/typeorm';
import { CallHandler, ExecutionContext } from '@nestjs/common';
import { of } from 'rxjs';
import { RoleMembership } from '@kineticflux/shared-dto';
import { AuditPlatformAccessInterceptor } from './auditPlatformAccess.interceptor.js';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import type { AuditPlatformAccessOptions } from '../decorators/auditPlatformAccess.decorator.js';

// Handler carrier used by makeCtx so the reflector mock can read the decorator
// options off the (faked) route handler.
interface DecoratorHandler {
  __decoratorOpts: AuditPlatformAccessOptions | null;
}

function makeCtx(req: Record<string, unknown>, decoratorOpts: AuditPlatformAccessOptions | null = null): ExecutionContext {
  const handler: DecoratorHandler = { __decoratorOpts: decoratorOpts };
  return {
    switchToHttp: () => ({ getRequest: () => req }),
    getHandler: () => handler,
    getClass: () => class {},
  } as unknown as ExecutionContext;
}

describe('AuditPlatformAccessInterceptor — three-bucket model', () => {
  let interceptor: AuditPlatformAccessInterceptor;
  let audit: { auditPlatformAction: jest.Mock };
  let reflector: Reflector;
  let membershipsRepo: { findOne: jest.Mock };

  beforeEach(async () => {
    audit = { auditPlatformAction: jest.fn().mockResolvedValue(undefined) };
    membershipsRepo = { findOne: jest.fn().mockResolvedValue(null) };
    reflector = new Reflector();
    // P2: Reflector.get expects a `Type | Function` target. The test passes a
    // DecoratorHandler object (not a real function) so the mock reads __decoratorOpts
    // from it. Accept `unknown` for the handler param and cast inside.
    jest.spyOn(reflector, 'get').mockImplementation((_key: unknown, handler: unknown) => (handler as DecoratorHandler).__decoratorOpts ?? undefined);
    // Provide the RoleMembership read-replica repo that the interceptor now
    // injects for the resolveAdminRole() helper (svc-26-F3 fix).
    const mod = await Test.createTestingModule({
      providers: [AuditPlatformAccessInterceptor, { provide: Reflector, useValue: reflector }, { provide: PlatformAuditLogService, useValue: audit }, { provide: getRepositoryToken(RoleMembership, 'read'), useValue: membershipsRepo }],
    }).compile();
    interceptor = mod.get(AuditPlatformAccessInterceptor);
  });

  function runWith(ctx: ExecutionContext): Promise<unknown> {
    const handler: CallHandler = { handle: () => of(undefined) };
    return new Promise((resolve) => interceptor.intercept(ctx, handler).subscribe({ complete: () => resolve(undefined) }));
  }

  it('bucket 2 — no impersonation + no decorator → skipped', async () => {
    const ctx = makeCtx({ impersonation: null, user: { sub: 'admin' }, query: {}, params: {} }, null);
    await runWith(ctx);
    // Allow the void this.maybeAudit() microtask to settle.
    await new Promise((r) => setImmediate(r));
    expect(audit.auditPlatformAction).not.toHaveBeenCalled();
  });

  it('bucket 1 — impersonation, no decorator → writes platform.impersonation.viewed', async () => {
    const ctx = makeCtx(
      {
        impersonation: { sessionId: 's1', adminUserId: 'admin', effectiveUserId: 'u', effectiveOrgId: 'o1' },
        user: { sub: 'admin' },
        query: { cursor: 'abc' },
        params: {},
        method: 'GET',
        path: '/x',
        route: { path: '/x' },
        platformRole: 'PLATFORM_ADMIN',
      },
      null,
    );
    await runWith(ctx);
    await new Promise((r) => setImmediate(r));
    expect(audit.auditPlatformAction).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: 'admin',
        action: 'platform.impersonation.viewed',
        impersonationSessionId: 's1',
        targetOrgId: 'o1',
        metadata: expect.objectContaining({ cursored: true }) as Record<string, unknown>,
      }),
    );
  });

  it('bucket 1 — impersonation + decorator → uses decorator action and resource', async () => {
    const ctx = makeCtx(
      {
        impersonation: { sessionId: 's2', adminUserId: 'admin', effectiveUserId: 'u', effectiveOrgId: 'o2' },
        user: { sub: 'admin' },
        params: { flowId: 'f1', orgId: 'o2' },
        query: {},
        method: 'GET',
        path: '/platform/flows/o2/f1',
        route: { path: '/platform/flows/:orgId/:flowId' },
        platformRole: 'PLATFORM_ADMIN',
      },
      { action: 'flow.viewed', targetResourceType: 'flow', targetResourceIdParam: 'flowId' },
    );
    await runWith(ctx);
    await new Promise((r) => setImmediate(r));
    expect(audit.auditPlatformAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'flow.viewed',
        targetResourceType: 'flow',
        targetResourceId: 'f1',
        impersonationSessionId: 's2',
      }),
    );
  });

  it('bucket 3 — no impersonation + decorator → writes the decorator action', async () => {
    const ctx = makeCtx(
      {
        impersonation: null,
        user: { sub: 'admin' },
        params: { flowId: 'f1', orgId: '33333333-3333-4333-8333-333333333333' },
        query: {},
        method: 'GET',
        path: '/platform/flows/o3/f1',
        route: { path: '/platform/flows/:orgId/:flowId' },
        platformRole: 'PLATFORM_ADMIN',
      },
      { action: 'flow.viewed', targetResourceType: 'flow', targetResourceIdParam: 'flowId' },
    );
    await runWith(ctx);
    await new Promise((r) => setImmediate(r));
    expect(audit.auditPlatformAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'flow.viewed',
        targetResourceType: 'flow',
        targetResourceId: 'f1',
        targetOrgId: '33333333-3333-4333-8333-333333333333',
        impersonationSessionId: null,
      }),
    );
  });

  it('svc-26-F3: resolves SUPER_ADMIN role from RoleMembership when req.platformRole is absent', async () => {
    // Simulate an impersonation on a non-platform route where PlatformAdminGuard
    // has not run — req.platformRole is undefined. The interceptor must look up
    // the real role from RoleMembership instead of defaulting to PLATFORM_ADMIN.
    membershipsRepo.findOne.mockResolvedValueOnce({ role: { roleENUM: 'SUPER_ADMIN' } });
    const ctx = makeCtx(
      {
        impersonation: { sessionId: 's3', adminUserId: 'admin-super', effectiveUserId: 'u', effectiveOrgId: 'o4' },
        user: { sub: 'admin-super' },
        // platformRole intentionally absent (undefined) — non-platform route
        query: {},
        params: {},
        method: 'GET',
        path: '/organizations/o4/flows',
        route: { path: '/organizations/:orgId/flows' },
      },
      null,
    );
    await runWith(ctx);
    await new Promise((r) => setImmediate(r));
    expect(audit.auditPlatformAction).toHaveBeenCalledWith(expect.objectContaining({ actorRole: 'SUPER_ADMIN' }));
  });
});
