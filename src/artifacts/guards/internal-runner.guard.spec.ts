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
});
