import type { Request, Response } from 'express';
import { AuthController, isHttpsRequest } from './auth.controller.js';
import type { AuthService, BuiltSession } from '../services/auth.service.js';
import { REFRESH_COOKIE_NAME } from '../strategies/refreshToken.strategy.js';
import type { LoginResponseDTO } from '@kineticflux/shared-dto';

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
