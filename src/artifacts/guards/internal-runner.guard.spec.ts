// svc/src/artifacts/guards/internal-runner.guard.spec.ts
import { InternalRunnerGuard } from './internal-runner.guard';
import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

function buildContext(
  token: string | undefined,
  overrides: { method?: string; url?: string; ip?: string } = {},
): ExecutionContext {
  const request = {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    method: overrides.method ?? 'POST',
    url: overrides.url ?? '/internal/runs/abc/resolve-secrets',
    ip: overrides.ip ?? '10.0.0.5',
  };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('InternalRunnerGuard', () => {
  const REAL_TOKEN = 'test-internal-token-abc123';
  let guard: InternalRunnerGuard;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.SVC_INTERNAL_TOKEN = REAL_TOKEN;
    guard = new InternalRunnerGuard();
    logSpy = jest.spyOn((guard as any).logger, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.SVC_INTERNAL_TOKEN;
    jest.restoreAllMocks();
  });

  it('allows valid token and logs the call', () => {
    const ctx = buildContext(REAL_TOKEN, { method: 'POST', url: '/internal/runs/abc/resolve-secrets', ip: '10.0.0.5' });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('POST /internal/runs/abc/resolve-secrets'),
    );
  });

  it('includes IP in the success audit log', () => {
    const ctx = buildContext(REAL_TOKEN, { ip: '192.168.1.100' });
    guard.canActivate(ctx);
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('192.168.1.100'),
    );
  });

  it('rejects missing token', () => {
    const ctx = buildContext(undefined);
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects wrong token', () => {
    const ctx = buildContext('wrong-token');
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects when SVC_INTERNAL_TOKEN is not set', () => {
    delete process.env.SVC_INTERNAL_TOKEN;
    const ctx = buildContext(REAL_TOKEN);
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  describe('HMAC verification', () => {
    function buildHmacContext(
      token: string,
      overrides: { method?: string; url?: string; ip?: string; sig?: string; ts?: string } = {},
    ): ExecutionContext {
      const headers: Record<string, string> = { authorization: `Bearer ${token}` };
      if (overrides.sig) headers['x-internal-signature'] = overrides.sig;
      if (overrides.ts) headers['x-internal-timestamp'] = overrides.ts;
      const request = {
        headers,
        method: overrides.method ?? 'POST',
        url: overrides.url ?? '/internal/runs/abc/resolve-secrets',
        ip: overrides.ip ?? '10.0.0.5',
      };
      return {
        switchToHttp: () => ({ getRequest: () => request }),
      } as unknown as ExecutionContext;
    }

    it('passes when HMAC headers are absent and REQUIRE_INTERNAL_HMAC is not set', () => {
      const ctx = buildHmacContext(REAL_TOKEN);
      expect(guard.canActivate(ctx)).toBe(true);
    });

    it('rejects when HMAC headers are absent and REQUIRE_INTERNAL_HMAC=true', () => {
      process.env.REQUIRE_INTERNAL_HMAC = 'true';
      const ctx = buildHmacContext(REAL_TOKEN);
      expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
      delete process.env.REQUIRE_INTERNAL_HMAC;
    });

    it('passes when HMAC is valid', () => {
      const { createHmac } = require('crypto');
      const ts = String(Math.floor(Date.now() / 1000));
      const path = '/internal/runs/abc/resolve-secrets';
      const sig = createHmac('sha256', REAL_TOKEN).update(`POST\n${path}\n${ts}`).digest('hex');
      const ctx = buildHmacContext(REAL_TOKEN, { ts, sig, url: path });
      expect(guard.canActivate(ctx)).toBe(true);
    });

    it('rejects when HMAC signature is wrong', () => {
      const ts = String(Math.floor(Date.now() / 1000));
      const ctx = buildHmacContext(REAL_TOKEN, { ts, sig: 'badbadbadbad' });
      expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
    });

    it('rejects when timestamp is expired', () => {
      const { createHmac } = require('crypto');
      const ts = String(Math.floor(Date.now() / 1000) - 60);
      const path = '/internal/runs/abc/resolve-secrets';
      const sig = createHmac('sha256', REAL_TOKEN).update(`POST\n${path}\n${ts}`).digest('hex');
      const ctx = buildHmacContext(REAL_TOKEN, { ts, sig, url: path });
      expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
    });
  });
});
