import { Test } from '@nestjs/testing';
import { Reflector } from '@nestjs/core';
import { CallHandler, ExecutionContext } from '@nestjs/common';
import { of } from 'rxjs';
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

  beforeEach(async () => {
    audit = { auditPlatformAction: jest.fn().mockResolvedValue(undefined) };
    reflector = new Reflector();
    // P2: Reflector.get expects a `Type | Function` target. The test passes a
    // DecoratorHandler object (not a real function) so the mock reads __decoratorOpts
    // from it. Accept `unknown` for the handler param and cast inside.
    jest.spyOn(reflector, 'get').mockImplementation((_key: unknown, handler: unknown) => (handler as DecoratorHandler).__decoratorOpts ?? undefined);
    const mod = await Test.createTestingModule({
      providers: [AuditPlatformAccessInterceptor, { provide: Reflector, useValue: reflector }, { provide: PlatformAuditLogService, useValue: audit }],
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
        params: { flowId: 'f1', orgId: 'o3' },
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
        targetOrgId: 'o3',
        impersonationSessionId: null,
      }),
    );
  });
});
