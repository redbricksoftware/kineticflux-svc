import type { Request, Response } from 'express';
import { AuthController, isHttpsRequest } from './auth.controller.js';
import type { AuthService, BuiltSession } from '../services/auth.service.js';
import { REFRESH_COOKIE_NAME } from '../strategies/refreshToken.strategy.js';
import type { LoginResponseDTO, ProfileResponseDTO, UserAccessResponseDTO, UserSummaryDTO } from '@kineticflux/shared-dto';
import type { RequestUser } from '../decorators/user.decorator.js';

/** Build a minimal Request stand-in for the protocol probe. */
function req(opts: { secure?: boolean; xfp?: string | string[] }): Request {
  return {
    secure: opts.secure ?? false,
    headers: opts.xfp === undefined ? {} : { 'x-forwarded-proto': opts.xfp },
  } as unknown as Request;
}

describe('isHttpsRequest (refresh-cookie Secure gate)', () => {
  it('is true when Express already marked the request secure (trust proxy resolved https)', () => {
    expect(isHttpsRequest(req({ secure: true }))).toBe(true);
  });

  it('is false on a genuine plain-http request (local dev) — no Secure flag', () => {
    expect(isHttpsRequest(req({ secure: false }))).toBe(false);
    expect(isHttpsRequest(req({ secure: false, xfp: 'http' }))).toBe(false);
  });

  // svc-auth-rbac-10: the direct X-Forwarded-Proto read was removed. The header
  // is now honored ONLY via Express's `req.secure` (which respects the validated
  // `trust proxy` allowlist). A spoofed header on a plain-http request must NOT
  // flip the Secure flag.
  it('ignores a spoofed X-Forwarded-Proto: https when req.secure is false', () => {
    expect(isHttpsRequest(req({ secure: false, xfp: 'https' }))).toBe(false);
    expect(isHttpsRequest(req({ secure: false, xfp: 'HTTPS' }))).toBe(false);
    expect(isHttpsRequest(req({ secure: false, xfp: 'https, http' }))).toBe(false);
    expect(isHttpsRequest(req({ secure: false, xfp: ['https', 'http'] }))).toBe(false);
  });

  it('trusts req.secure regardless of any header value (proxy already resolved it)', () => {
    // When the trusted proxy terminates TLS, Express sets req.secure=true from
    // the trusted X-Forwarded-Proto; the raw header value here is irrelevant.
    expect(isHttpsRequest(req({ secure: true, xfp: 'http' }))).toBe(true);
  });
});

// ──────────────────────────────────────────────────────────────────────────────
// SVC-TEST-001: the composed refresh-cookie ATTRIBUTES (httpOnly, sameSite,
// secure, path, maxAge) — the documented CSRF control (CLAUDE.md) — had zero
// coverage beyond the isHttpsRequest probe. refreshCookieOptions/
// setRefreshCookie/clearRefreshCookie are module-private, so we assert the
// composed Set-Cookie call args indirectly via the route handlers that call
// them (res.cookie / res.clearCookie), which is exactly what an HTTP client
// would observe.
// ──────────────────────────────────────────────────────────────────────────────
describe('AuthController — refresh-cookie security flags (SVC-TEST-001)', () => {
  function fakeRes(): { cookie: jest.Mock; clearCookie: jest.Mock } {
    return { cookie: jest.fn(), clearCookie: jest.fn() };
  }

  const session: BuiltSession = {
    response: { accessToken: 'tok-abc', user: {} } as unknown as LoginResponseDTO,
    refreshToken: 'refresh-tok-xyz',
    refreshMaxAgeMs: 2_592_000_000,
  };

  it('login sets the refresh cookie with httpOnly, sameSite=strict, path=/auth, and secure derived from the request protocol', async () => {
    const authSvc = { login: jest.fn().mockResolvedValue(session) } as unknown as AuthService;
    const controller = new AuthController(authSvc);
    const res = fakeRes();

    await controller.login({ emailOrUserName: 'a@b', password: 'x' }, req({ secure: true }), res as unknown as Response);

    expect(res.cookie).toHaveBeenCalledWith(REFRESH_COOKIE_NAME, 'refresh-tok-xyz', {
      httpOnly: true,
      sameSite: 'strict',
      secure: true,
      path: '/auth',
      maxAge: session.refreshMaxAgeMs,
    });
  });

  it('keeps the refresh cookie to the path that the browser sees, where svc is below /api', async () => {
    const before = process.env.PUBLIC_BASE_URL;
    process.env.PUBLIC_BASE_URL = 'https://flows.example.com/api';
    try {
      const controller = new AuthController({ login: jest.fn().mockResolvedValue(session) } as unknown as AuthService);
      const res = fakeRes();
      await controller.login({ emailOrUserName: 'a@b', password: 'x' }, req({ secure: true }), res as unknown as Response);
      expect(res.cookie).toHaveBeenCalledWith(REFRESH_COOKIE_NAME, 'refresh-tok-xyz', expect.objectContaining({ path: '/api/auth' }));
    } finally {
      if (before === undefined) delete process.env.PUBLIC_BASE_URL;
      else process.env.PUBLIC_BASE_URL = before;
    }
  });

  it('login passes on the cookie of the session that the browser had, which the new one replaces', async () => {
    const authSvc = { login: jest.fn().mockResolvedValue(session) };
    const controller = new AuthController(authSvc as unknown as AuthService);
    const dto = { emailOrUserName: 'a@b', password: 'x' };
    await controller.login(dto, { secure: true, cookies: { [REFRESH_COOKIE_NAME]: 'old' } } as unknown as Request, fakeRes() as unknown as Response);
    expect(authSvc.login).toHaveBeenCalledWith(dto, 'old');
  });

  it('login sets secure:false on a genuine plain-http request (local dev)', async () => {
    const authSvc = { login: jest.fn().mockResolvedValue(session) } as unknown as AuthService;
    const controller = new AuthController(authSvc);
    const res = fakeRes();

    await controller.login({ emailOrUserName: 'a@b', password: 'x' }, req({ secure: false }), res as unknown as Response);

    expect(res.cookie).toHaveBeenCalledWith(REFRESH_COOKIE_NAME, expect.any(String), expect.objectContaining({ secure: false }));
  });

  it('refresh rotates the cookie with the same security attributes', async () => {
    const authSvc = { refresh: jest.fn().mockResolvedValue(session) } as unknown as AuthService;
    const controller = new AuthController(authSvc);
    const res = fakeRes();

    await controller.refresh({ payload: { sub: 'u1', jti: 'j1' } }, req({ secure: true }), res as unknown as Response);

    expect(res.cookie).toHaveBeenCalledWith(REFRESH_COOKIE_NAME, 'refresh-tok-xyz', expect.objectContaining({ httpOnly: true, sameSite: 'strict', secure: true, path: '/auth' }));
  });

  it('changePassword rotates the cookie with the same security attributes', async () => {
    const authSvc = { changePassword: jest.fn().mockResolvedValue(session) } as unknown as AuthService;
    const controller = new AuthController(authSvc);
    const res = fakeRes();

    await controller.changePassword({ sub: 'u1' } as never, { oldPassword: 'a', newPassword: 'b' }, req({ secure: true }), res as unknown as Response);

    expect(res.cookie).toHaveBeenCalledWith(REFRESH_COOKIE_NAME, 'refresh-tok-xyz', expect.objectContaining({ httpOnly: true, sameSite: 'strict', secure: true, path: '/auth' }));
  });

  it('logout clears the refresh cookie at the matching Path (so the browser actually drops it)', async () => {
    const authSvc = { logout: jest.fn().mockResolvedValue(undefined) } as unknown as AuthService;
    const controller = new AuthController(authSvc);
    const res = fakeRes();

    await controller.logout({ payload: { sub: 'u1', jti: 'j1' } }, res as unknown as Response);

    expect(res.clearCookie).toHaveBeenCalledWith(REFRESH_COOKIE_NAME, { path: '/auth' });
  });
});

// ────────────────────────────────────────────────────────────────────────────
// authctl-F1 (MED, security): @Throttle metadata pinned per credential-handling
// route. The global ThrottlerModule skips enforcement under NODE_ENV==='test'
// (app.module.ts), so runtime throttling can't be exercised in a unit spec —
// this reflection-based assertion is the only regression guard against a
// dropped or loosened @Throttle decorator on any of these anti-brute-force
// bounds, including changePassword — which triggers a bcrypt.compare against
// the caller-supplied OLD password and, prior to this fix, was reachable at
// the global 300/min default (not the tight 10/min credential bound), letting
// a caller holding a valid/stolen access token brute-force the old password.
// Mirrors the OrgVaultController @Throttle-reflection pattern
// (orgVault.controller.spec.ts, orgvaultcont-1-2).
// ────────────────────────────────────────────────────────────────────────────
describe('AuthController — @Throttle metadata on every credential-handling route', () => {
  const THROTTLED_ROUTES = ['login', 'changePassword', 'requestPasswordReset', 'confirmPasswordReset'] as const;

  it.each(THROTTLED_ROUTES)('%s carries @Throttle(AUTH_THROTTLE) = { default: { limit: 10, ttl: 60_000 } }', (methodName) => {
    const handler = (AuthController.prototype as unknown as Record<string, object>)[methodName];
    expect(handler).toBeDefined();
    const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', handler) as number | undefined;
    const ttl = Reflect.getMetadata('THROTTLER:TTLdefault', handler) as number | undefined;
    expect(limit).toBe(10);
    expect(ttl).toBe(60_000);
  });

  // Negative control: non-credential routes must NOT carry this throttle —
  // proves the assertion above distinguishes decorated from undecorated
  // handlers rather than reading some class-wide default.
  it.each(['profile', 'useraccess', 'updateProfile', 'logout'] as const)('%s does NOT carry AUTH_THROTTLE (negative control)', (methodName) => {
    const handler = (AuthController.prototype as unknown as Record<string, object>)[methodName];
    const limit = Reflect.getMetadata('THROTTLER:LIMITdefault', handler) as number | undefined;
    expect(limit).toBeUndefined();
  });
});

// ────────────────────────────────────────────────────────────────────────────
// authctl-F3: prior coverage stopped at the refresh-cookie flags. None of
// changePassword/updateProfile/profile/useraccess/requestPasswordReset/
// confirmPasswordReset asserted that the handler forwards the correct
// identity/dto to AuthService — a regression that forwarded the wrong id
// (e.g. a swapped param) or silently dropped a service call would have
// passed every existing test in this file.
// ────────────────────────────────────────────────────────────────────────────
describe('AuthController — handlers call AuthService with the forwarded identity/dto (authctl-F3)', () => {
  function fakeRes(): { cookie: jest.Mock; clearCookie: jest.Mock } {
    return { cookie: jest.fn(), clearCookie: jest.fn() };
  }

  const mockUser: RequestUser = {
    sub: 'user-forwarded-id',
    username: 'tester',
    tokenVersion: 0,
    userPermissions: [],
    mustChangePassword: false,
  };

  it('changePassword calls auth.changePassword with user.sub and the dto', async () => {
    const session: BuiltSession = {
      response: { accessToken: 'tok', user: {} } as unknown as LoginResponseDTO,
      refreshToken: 'refresh-tok',
      refreshMaxAgeMs: 1000,
    };
    // NOT cast to AuthService here (only at the constructor call below) — keeping
    // this reference typed as a plain jest.Mock avoids @typescript-eslint/unbound-method,
    // which fires on `expect(x.method)` when `x` is typed as the real class.
    const authSvc = { changePassword: jest.fn().mockResolvedValue(session) };
    const controller = new AuthController(authSvc as unknown as AuthService);
    const dto = { oldPassword: 'old-pw', newPassword: 'new-pw' };

    await controller.changePassword(mockUser, dto, req({ secure: true }), fakeRes() as unknown as Response);

    expect(authSvc.changePassword).toHaveBeenCalledWith('user-forwarded-id', dto);
  });

  it('updateProfile calls auth.updateProfile with user.sub and the dto', async () => {
    const summary = { userId: 'user-forwarded-id' } as unknown as UserSummaryDTO;
    const authSvc = { updateProfile: jest.fn().mockResolvedValue(summary) };
    const controller = new AuthController(authSvc as unknown as AuthService);
    const dto = { name: 'New Name' };

    const result = await controller.updateProfile(mockUser, dto);

    expect(authSvc.updateProfile).toHaveBeenCalledWith('user-forwarded-id', dto);
    expect(result).toBe(summary);
  });

  it('profile calls auth.getProfile with user.sub', async () => {
    const profileResponse = { memberships: [] } as unknown as ProfileResponseDTO;
    const authSvc = { getProfile: jest.fn().mockResolvedValue(profileResponse) };
    const controller = new AuthController(authSvc as unknown as AuthService);

    const result = await controller.profile(mockUser);

    expect(authSvc.getProfile).toHaveBeenCalledWith('user-forwarded-id');
    expect(result).toBe(profileResponse);
  });

  it('useraccess calls auth.getUserAccess with user.sub', async () => {
    const accessResponse = { userPermissions: [] } as unknown as UserAccessResponseDTO;
    const authSvc = { getUserAccess: jest.fn().mockResolvedValue(accessResponse) };
    const controller = new AuthController(authSvc as unknown as AuthService);

    const result = await controller.useraccess(mockUser);

    expect(authSvc.getUserAccess).toHaveBeenCalledWith('user-forwarded-id');
    expect(result).toBe(accessResponse);
  });

  it('requestPasswordReset calls auth.requestPasswordReset with the dto', async () => {
    const authSvc = { requestPasswordReset: jest.fn().mockResolvedValue(undefined) };
    const controller = new AuthController(authSvc as unknown as AuthService);
    const dto = { emailOrUserName: 'a@b.example' };

    await controller.requestPasswordReset(dto);

    expect(authSvc.requestPasswordReset).toHaveBeenCalledWith(dto);
  });

  it('confirmPasswordReset calls auth.confirmPasswordReset with the dto', async () => {
    const authSvc = { confirmPasswordReset: jest.fn().mockResolvedValue(undefined) };
    const controller = new AuthController(authSvc as unknown as AuthService);
    const dto = { token: 'reset-tok', newPassword: 'new-pw' };

    await controller.confirmPasswordReset(dto);

    expect(authSvc.confirmPasswordReset).toHaveBeenCalledWith(dto);
  });
});
