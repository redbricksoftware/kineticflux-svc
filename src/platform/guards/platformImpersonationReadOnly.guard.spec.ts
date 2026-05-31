import { Test } from '@nestjs/testing';
import { BadRequestException, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ImpersonationElevation } from '@kineticflux/shared-dto';
import { PlatformImpersonationReadOnlyGuard } from './platformImpersonationReadOnly.guard.js';

function ctxFor(req: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => ({}) }),
    getHandler: () => () => {},
    getClass: () => class {},
  } as unknown as ExecutionContext;
}

async function build() {
  const elevations = { insert: jest.fn().mockResolvedValue({}) };
  const mod = await Test.createTestingModule({
    providers: [PlatformImpersonationReadOnlyGuard, { provide: getRepositoryToken(ImpersonationElevation), useValue: elevations }],
  }).compile();
  return { guard: mod.get(PlatformImpersonationReadOnlyGuard), elevations };
}

describe('PlatformImpersonationReadOnlyGuard', () => {
  it('passes through when no impersonation is active', async () => {
    const { guard, elevations } = await build();
    await expect(guard.canActivate(ctxFor({ impersonation: null, method: 'POST', header: () => undefined }))).resolves.toBe(true);
    expect(elevations.insert).not.toHaveBeenCalled();
  });

  it('passes through GET/HEAD/OPTIONS during impersonation', async () => {
    const { guard, elevations } = await build();
    const req = { impersonation: { sessionId: 's' }, method: 'GET', header: () => undefined };
    await expect(guard.canActivate(ctxFor(req))).resolves.toBe(true);
    expect(elevations.insert).not.toHaveBeenCalled();
  });

  it('403s a write without elevation headers (IMPERSONATION_READ_ONLY)', async () => {
    const { guard } = await build();
    const req = { impersonation: { sessionId: 's' }, method: 'POST', header: () => undefined };
    await expect(guard.canActivate(ctxFor(req))).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('400s a write with too-short reason (ELEVATION_REASON_INVALID)', async () => {
    const { guard } = await build();
    const req = {
      impersonation: { sessionId: 's' },
      method: 'POST',
      header: (k: string) => (k === 'x-impersonation-elevate' ? '1' : k === 'x-impersonation-reason' ? 'short' : undefined),
    };
    await expect(guard.canActivate(ctxFor(req))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('writes the elevation row BEFORE the handler runs and allows the request', async () => {
    const { guard, elevations } = await build();
    const req = {
      impersonation: { sessionId: 'sess-w' },
      method: 'POST',
      path: '/organizations/org-1/flows',
      route: { path: '/organizations/:orgId/flows' },
      params: { orgId: 'org-1' },
      header: (k: string) => (k === 'x-impersonation-elevate' ? '1' : k === 'x-impersonation-reason' ? 'creating connector for ticket SUP-1234' : undefined),
    };
    await expect(guard.canActivate(ctxFor(req))).resolves.toBe(true);
    expect(elevations.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-w',
        method: 'POST',
        route: '/organizations/:orgId/flows',
        routeParams: { orgId: 'org-1' },
        reason: 'creating connector for ticket SUP-1234',
        outcome: 'allowed',
      }),
    );
  });
});
