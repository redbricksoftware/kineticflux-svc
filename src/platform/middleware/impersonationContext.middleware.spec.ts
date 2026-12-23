import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import type { Response } from 'express';
import jwt from 'jsonwebtoken';
import { ImpersonationSession } from '@kineticflux/shared-dto';
import { ImpersonationContextMiddleware } from './impersonationContext.middleware.js';
import type { RequestWithImpersonation } from './impersonationContext.middleware.js';
import { PlatformAuditLogService } from '../services/platformAuditLog.service.js';
import { UserService } from '../../auth/services/user.service.js';
import { ACCESS_TOKEN_SECRET_INJECT } from '../../auth/strategies/accessToken.strategy.js';
import { getImpersonationContext } from '../helpers/impersonationContext.als.js';

const SECRET = 'test-jwt-secret';
// SVC-PERF-013: the middleware now gates the impersonation-session DB lookup
// on PLATFORM_IMPERSONATE (platform scope) already present in the caller's
// OWN access token — so every existing "admin" fixture must carry that
// permission to keep exercising the DB-query paths these tests assert on.
// A caller WITHOUT it (ordinary org user) is covered by the dedicated
// gate tests below.
function bearerHeader(sub: string, userPermissions: Array<{ organizationId: string | null; permissions: string[] }> = [{ organizationId: null, permissions: ['PLATFORM_IMPERSONATE'] }]): string {
  return 'Bearer ' + jwt.sign({ sub, userPermissions }, SECRET);
}

/** Minimal request shape the middleware reads; cast once at the boundary to the
 *  full RequestWithImpersonation (a real Express Request has hundreds of fields
 *  the middleware never touches). */
type ReqInit = {
  headers?: Record<string, string>;
  method?: string;
  path?: string;
  route?: { path: string };
};
function makeReq(init: ReqInit): RequestWithImpersonation {
  return init as unknown as RequestWithImpersonation;
}
const emptyRes = { once: jest.fn() } as unknown as Response;

function makeRepos() {
  return {
    sessionsReader: { createQueryBuilder: jest.fn() },
    // Typed so update.mock.calls[i] is the real [id, patch] tuple (used by the hard-cap assertion).
    sessionsWriter: {
      update: jest.fn().mockResolvedValue({}) as jest.Mock<Promise<unknown>, [string, { expiresAt: Date; lastActivityAt: Date }]>,
    },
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
      { provide: PlatformAuditLogService, useValue: { auditPlatformAction: jest.fn().mockResolvedValue(undefined) } },
    ],
  }).compile();
  return mod.get(ImpersonationContextMiddleware);
}

describe('ImpersonationContextMiddleware', () => {
  it('passes through when no Authorization header is present', async () => {
    const mw = await build(makeRepos());
    const next = jest.fn();
    await mw.use(makeReq({ headers: {} }), emptyRes, next);
    expect(next).toHaveBeenCalled();
  });

  it('passes through when the JWT is malformed (downstream AccessTokenGuard will 401)', async () => {
    const mw = await build(makeRepos());
    const next = jest.fn();
    await mw.use(makeReq({ headers: { authorization: 'Bearer not-a-jwt' } }), emptyRes, next);
    expect(next).toHaveBeenCalled();
  });

  it('rejects a token with alg:none even when the payload is otherwise valid (svc-auth-rbac-1)', async () => {
    const deps = makeRepos();
    const mw = await build(deps);
    const next = jest.fn();
    // alg:none is the canonical algorithm-confusion attack. With the HS256 pin
    // the verify must throw, so the middleware passes through WITHOUT loading any
    // impersonation context and WITHOUT touching the session repo.
    const unsignedToken = jwt.sign({ sub: 'admin' }, '', { algorithm: 'none' });
    const req = makeReq({ headers: { authorization: 'Bearer ' + unsignedToken }, method: 'GET', path: '/x', route: { path: '/x' } });
    await mw.use(req, emptyRes, next);
    expect(next).toHaveBeenCalled();
    expect(req.impersonation).toBeUndefined();
    expect(deps.sessionsReader.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('rejects a token signed with a different HMAC algorithm (HS512) even when the secret matches (svc-auth-rbac-1)', async () => {
    const deps = makeRepos();
    const mw = await build(deps);
    const next = jest.fn();
    // HS512 with the SAME secret: the signature is cryptographically valid for
    // that secret, but the algorithm is not the pinned HS256, so verify must
    // reject. Without the pin, jwt.verify would accept this token.
    const hs512Token = jwt.sign({ sub: 'admin' }, SECRET, { algorithm: 'HS512' });
    const req = makeReq({ headers: { authorization: 'Bearer ' + hs512Token }, method: 'GET', path: '/x', route: { path: '/x' } });
    await mw.use(req, emptyRes, next);
    expect(next).toHaveBeenCalled();
    expect(req.impersonation).toBeUndefined();
    expect(deps.sessionsReader.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('passes through with null impersonation when route is exempt', async () => {
    const deps = makeRepos();
    const mw = await build(deps);
    const next = jest.fn();
    const req = makeReq({ headers: { authorization: bearerHeader('admin') }, method: 'POST', path: '/platform/impersonate/end', route: { path: '/platform/impersonate/end' } });
    await mw.use(req, emptyRes, next);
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
    const req = makeReq({ headers: { authorization: bearerHeader('admin') }, method: 'POST', path: '/Platform/Impersonate/End/', route: { path: '/{*path}' } });
    await mw.use(req, emptyRes, next);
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
    const req = makeReq({ headers: { authorization: bearerHeader('admin') }, method: 'GET', path: '/x', route: { path: '/x' } });
    await mw.use(req, emptyRes, () => {
      seenCtx = getImpersonationContext();
    });

    expect(req.impersonation).toMatchObject({
      sessionId: 'sess-1',
      effectiveUserId: 'tgt',
      effectiveOrgId: 'org-1',
      adminUserId: 'admin',
    });
    expect(req.impersonation?.effectiveUserPermissions).toEqual([{ organizationId: 'org-1', permissions: ['FLOW_READ'] }]);
    expect(seenCtx?.sessionId).toBe('sess-1');
  });

  it('leaves out what the user may do in other organizations and on the platform (svc-085-01)', async () => {
    const deps = makeRepos();
    const session = { id: 'sess-1', adminUserId: 'admin', targetUserId: 'tgt', targetOrgId: 'org-1', startedAt: new Date(), expiresAt: new Date(Date.now() + 60_000), lastActivityAt: new Date() };
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({ where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(session) });
    deps.users.computeUserPermissions.mockResolvedValue(['org-2', 'org-1', null].map((organizationId) => ({ organizationId, permissions: ['FLOW_READ'] })));
    const mw = await build(deps);
    const req = makeReq({ headers: { authorization: bearerHeader('admin') }, method: 'GET', path: '/x' });
    await mw.use(req, emptyRes, () => undefined);
    expect(req.impersonation?.effectiveUserPermissions).toEqual([{ organizationId: 'org-1', permissions: ['FLOW_READ'] }]);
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
    const req = makeReq({ headers: { authorization: bearerHeader('admin') }, method: 'GET', path: '/x', route: { path: '/x' } });
    await mw.use(req, emptyRes, () => {});
    await new Promise((r) => setImmediate(r)); // let fire-and-forget land
    const updateCall = deps.sessionsWriter.update.mock.calls[0];
    expect(updateCall[0]).toBe('sess-cap');
    const newExpiresAt = updateCall[1].expiresAt;
    const hardCap = new Date(startedAt.getTime() + 4 * 3_600_000);
    expect(newExpiresAt.getTime()).toBeLessThanOrEqual(hardCap.getTime());
  });

  // passport takes them all, so the request went on as the admin, outside the limits of the session.
  it.each(['Bearer ', 'bearer ', 'BEARER ', 'Bearer\t'])('finds the session with the scheme written as %j (svc-952-01)', async (scheme) => {
    const deps = makeRepos();
    const session = { id: 's', adminUserId: 'admin', targetUserId: 'tgt', targetOrgId: 'org-1', startedAt: new Date(), expiresAt: new Date(Date.now() + 60_000), lastActivityAt: new Date() };
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({ where: jest.fn().mockReturnThis(), andWhere: jest.fn().mockReturnThis(), getOne: jest.fn().mockResolvedValue(session) });
    const mw = await build(deps);
    const req = makeReq({ headers: { authorization: bearerHeader('admin').replace('Bearer ', scheme) }, method: 'GET', path: '/x' });
    await mw.use(req, emptyRes, () => undefined);
    expect(req.impersonation?.sessionId).toBe('s');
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
    await mw.use(makeReq({ headers: { authorization: bearerHeader('admin') }, method: 'GET', path: '/x', route: { path: '/x' } }), emptyRes, next);
    expect(next).toHaveBeenCalled();
  });

  // ---------------------------------------------------------------------------
  // SVC-PERF-013 — skip the DB lookup for callers who can't possibly be impersonating
  // ---------------------------------------------------------------------------

  it('SVC-PERF-013: skips the impersonation-session DB query for a caller without PLATFORM_IMPERSONATE (ordinary org user)', async () => {
    const deps = makeRepos();
    const mw = await build(deps);
    const next = jest.fn();
    const orgUserToken = bearerHeader('org-user', [{ organizationId: 'org-1', permissions: ['FLOW_READ', 'FLOW_EDIT'] }]);
    const req = makeReq({ headers: { authorization: orgUserToken }, method: 'GET', path: '/x', route: { path: '/x' } });

    await mw.use(req, emptyRes, next);

    expect(next).toHaveBeenCalled();
    expect(req.impersonation).toBeNull();
    expect(deps.sessionsReader.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('SVC-PERF-013: skips the DB query when the token carries no userPermissions claim at all', async () => {
    const deps = makeRepos();
    const mw = await build(deps);
    const next = jest.fn();
    // A JWT missing userPermissions entirely (e.g. an older/malformed token) must
    // fail closed on the gate — never treated as "possibly impersonating".
    const bareToken = 'Bearer ' + jwt.sign({ sub: 'no-perms-user' }, SECRET);
    const req = makeReq({ headers: { authorization: bareToken }, method: 'GET', path: '/x', route: { path: '/x' } });

    await mw.use(req, emptyRes, next);

    expect(req.impersonation).toBeNull();
    expect(deps.sessionsReader.createQueryBuilder).not.toHaveBeenCalled();
  });

  it('SVC-PERF-013: still queries the DB for a SUPER_ADMIN_SUPER_ADMIN wildcard holder even without an explicit PLATFORM_IMPERSONATE grant', async () => {
    const deps = makeRepos();
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    });
    const mw = await build(deps);
    const next = jest.fn();
    const superAdminToken = bearerHeader('super-admin', [{ organizationId: null, permissions: ['SUPER_ADMIN_SUPER_ADMIN'] }]);
    const req = makeReq({ headers: { authorization: superAdminToken }, method: 'GET', path: '/x', route: { path: '/x' } });

    await mw.use(req, emptyRes, next);

    expect(deps.sessionsReader.createQueryBuilder).toHaveBeenCalled();
  });

  it('SVC-PERF-013: queries the DB when PLATFORM_IMPERSONATE is granted at the platform scope (organizationId: null)', async () => {
    const deps = makeRepos();
    deps.sessionsReader.createQueryBuilder = jest.fn().mockReturnValue({
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      getOne: jest.fn().mockResolvedValue(null),
    });
    const mw = await build(deps);
    const next = jest.fn();
    const req = makeReq({ headers: { authorization: bearerHeader('admin') }, method: 'GET', path: '/x', route: { path: '/x' } });

    await mw.use(req, emptyRes, next);

    expect(deps.sessionsReader.createQueryBuilder).toHaveBeenCalled();
    expect(req.impersonation).toBeNull(); // no active session found
  });

  it('SVC-PERF-013: does NOT treat an org-scoped PLATFORM_IMPERSONATE-named grant as platform-level (must be organizationId: null)', async () => {
    const deps = makeRepos();
    const mw = await build(deps);
    const next = jest.fn();
    // Same permission string, but scoped to an org — evaluateUserPermissions
    // must not credit it as the platform-level grant PlatformImpersonationController
    // actually requires.
    const orgScopedToken = bearerHeader('org-admin', [{ organizationId: 'org-1', permissions: ['PLATFORM_IMPERSONATE'] }]);
    const req = makeReq({ headers: { authorization: orgScopedToken }, method: 'GET', path: '/x', route: { path: '/x' } });

    await mw.use(req, emptyRes, next);

    expect(deps.sessionsReader.createQueryBuilder).not.toHaveBeenCalled();
  });
});
