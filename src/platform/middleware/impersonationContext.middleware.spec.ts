import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import * as jwt from 'jsonwebtoken';
import { ImpersonationSession } from '@kineticflux/shared-dto';
import { ImpersonationContextMiddleware } from './impersonationContext.middleware.js';
import { UserService } from '../../auth/services/user.service.js';
import { ACCESS_TOKEN_SECRET_INJECT } from '../../auth/strategies/accessToken.strategy.js';
import { getImpersonationContext } from '../helpers/impersonationContext.als.js';

const SECRET = 'test-jwt-secret';
function bearerHeader(sub: string): string {
  return 'Bearer ' + jwt.sign({ sub }, SECRET);
}

function makeRepos() {
  return {
    sessionsReader: { createQueryBuilder: jest.fn() },
    sessionsWriter: { update: jest.fn().mockResolvedValue({}) },
    users: {
      computeUserPermissions: jest.fn().mockResolvedValue([{ organizationId: 'org-1', permissions: ['FLOW_READ'] }]),
    },
  };
}

async function build(deps: ReturnType<typeof makeRepos>): Promise<ImpersonationContextMiddleware> {
  const mod = await Test.createTestingModule({
    providers: [
      ImpersonationContextMiddleware,
      { provide: getRepositoryToken(ImpersonationSession, 'read'), useValue: deps.sessionsReader },
      { provide: getRepositoryToken(ImpersonationSession), useValue: deps.sessionsWriter },
      { provide: UserService, useValue: deps.users },
      { provide: ACCESS_TOKEN_SECRET_INJECT, useValue: SECRET },
    ],
  }).compile();
  return mod.get(ImpersonationContextMiddleware);
}

describe('ImpersonationContextMiddleware', () => {
  it('passes through when no Authorization header is present', async () => {
    const mw = await build(makeRepos());
    const next = jest.fn();
    await mw.use({ headers: {} } as any, {} as any, next);
    expect(next).toHaveBeenCalled();
  });

  it('passes through when the JWT is malformed (downstream AccessTokenGuard will 401)', async () => {
    const mw = await build(makeRepos());
    const next = jest.fn();
    await mw.use({ headers: { authorization: 'Bearer not-a-jwt' } } as any, {} as any, next);
    expect(next).toHaveBeenCalled();
  });

  it('passes through with null impersonation when route is exempt', async () => {
    const deps = makeRepos();
    const mw = await build(deps);
    const next = jest.fn();
    const req: any = { headers: { authorization: bearerHeader('admin') }, method: 'POST', path: '/platform/impersonate/end', route: { path: '/platform/impersonate/end' } };
    await mw.use(req, {} as any, next);
    expect(req.impersonation).toBeNull();
    expect(deps.sessionsReader.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('treats a trailing-slash / mixed-case variant of an exempt route as exempt (R-10.8)', async () => {
    const deps = makeRepos();
    const mw = await build(deps);
    const next = jest.fn();
    // `/Platform/Impersonate/End/` differs from the exempt key only by case and
    // a trailing slash — normalization must still match so the impersonation
    // context is cleared and no session lookup happens.
    const req: any = { headers: { authorization: bearerHeader('admin') }, method: 'POST', path: '/Platform/Impersonate/End/', route: { path: '/{*path}' } };
    await mw.use(req, {} as any, next);
    expect(req.impersonation).toBeNull();
    expect(deps.sessionsReader.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('attaches impersonation context when an active session exists', async () => {
    const deps = makeRepos();
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({
        id: 'sess-1',
        adminUserId: 'admin',
        targetUserId: 'tgt',
        targetOrgId: 'org-1',
        startedAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 60 * 60_000),
        lastActivityAt: new Date(Date.now() - 60_000),
      }),
    });
    const mw = await build(deps);
    let seenCtx: ReturnType<typeof getImpersonationContext>;
    const req: any = { headers: { authorization: bearerHeader('admin') }, method: 'GET', path: '/x', route: { path: '/x' } };
    await mw.use(req, {} as any, () => {
      seenCtx = getImpersonationContext();
    });

    expect(req.impersonation).toMatchObject({
      sessionId: 'sess-1',
      effectiveUserId: 'tgt',
      effectiveOrgId: 'org-1',
      adminUserId: 'admin',
    });
    expect(req.impersonation.effectiveUserPermissions).toEqual([{ organizationId: 'org-1', permissions: ['FLOW_READ'] }]);
    expect(seenCtx?.sessionId).toBe('sess-1');
  });

  it('caps activity-bump expiresAt at startedAt + IMPERSONATION_HARD_CAP_HOURS', async () => {
    const deps = makeRepos();
    const startedAt = new Date(Date.now() - 3.9 * 3_600_000); // 3h54m ago
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({
        id: 'sess-cap',
        adminUserId: 'admin',
        targetUserId: 'tgt',
        targetOrgId: 'org-1',
        startedAt,
        expiresAt: new Date(Date.now() + 60_000),
        lastActivityAt: new Date(),
      }),
    });
    const mw = await build(deps);
    const req: any = { headers: { authorization: bearerHeader('admin') }, method: 'GET', path: '/x', route: { path: '/x' } };
    await mw.use(req, {} as any, () => {});
    await new Promise((r) => setImmediate(r)); // let fire-and-forget land
    const updateCall = deps.sessionsWriter.update.mock.calls[0];
    expect(updateCall[0]).toBe('sess-cap');
    const newExpiresAt = updateCall[1].expiresAt as Date;
    const hardCap = new Date(startedAt.getTime() + 4 * 3_600_000);
    expect(newExpiresAt.getTime()).toBeLessThanOrEqual(hardCap.getTime());
  });

  it('does not break the request when activity-bump fails', async () => {
    const deps = makeRepos();
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue({
        id: 'sess-2',
        adminUserId: 'admin',
        targetUserId: 'tgt',
        targetOrgId: 'org-1',
        startedAt: new Date(),
        expiresAt: new Date(),
        lastActivityAt: new Date(),
      }),
    });
    deps.sessionsWriter.update.mockRejectedValueOnce(new Error('boom'));
    const mw = await build(deps);
    const next = jest.fn();
    await mw.use({ headers: { authorization: bearerHeader('admin') }, method: 'GET', path: '/x', route: { path: '/x' } } as any, {} as any, next);
    expect(next).toHaveBeenCalled();
  });
});
