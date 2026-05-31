import { InternalRunnerGuard } from './internal-runner.guard.js';
import { Logger, UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { createHmac } from 'node:crypto';

const REAL_TOKEN = 'test-internal-token-abc123';
const DEFAULT_PATH = '/internal/runs/abc/resolve-secrets';

function signHmac(token: string, method: string, path: string, ts: string): string {
  return createHmac('sha256', token).update(`${method}\n${path}\n${ts}`).digest('hex');
}

function buildContext(token: string | undefined, overrides: { method?: string; url?: string; ip?: string; sig?: string; ts?: string } = {}): ExecutionContext {
  const method = overrides.method ?? 'POST';
  const url = overrides.url ?? DEFAULT_PATH;
  const headers: Record<string, string | undefined> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (overrides.sig) headers['x-internal-signature'] = overrides.sig;
  if (overrides.ts) headers['x-internal-timestamp'] = overrides.ts;
  const request = { headers, method, url, ip: overrides.ip ?? '10.0.0.5' };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function buildValidContext(overrides: { method?: string; url?: string; ip?: string } = {}): ExecutionContext {
  const method = overrides.method ?? 'POST';
  const url = overrides.url ?? DEFAULT_PATH;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = signHmac(REAL_TOKEN, method, url, ts);
  return buildContext(REAL_TOKEN, { method, url, ip: overrides.ip, sig, ts });
}

describe('InternalRunnerGuard', () => {
  let guard: InternalRunnerGuard;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    process.env.SVC_INTERNAL_TOKEN = REAL_TOKEN;
    guard = new InternalRunnerGuard();
    logSpy = jest.spyOn((guard as unknown as { logger: Logger }).logger, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    delete process.env.SVC_INTERNAL_TOKEN;
    jest.restoreAllMocks();
  });

  it('allows valid token + HMAC and logs the call', () => {
    const ctx = buildValidContext({ method: 'POST', url: DEFAULT_PATH, ip: '10.0.0.5' });
    expect(guard.canActivate(ctx)).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('POST /internal/runs/abc/resolve-secrets'));
  });

  it('includes IP in the success audit log', () => {
    const ctx = buildValidContext({ ip: '192.168.1.100' });
    guard.canActivate(ctx);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('192.168.1.100'));
  });

  it('rejects missing bearer token', () => {
    expect(() => guard.canActivate(buildContext(undefined))).toThrow(UnauthorizedException);
  });

  it('rejects wrong bearer token', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmac('wrong-token', 'POST', DEFAULT_PATH, ts);
    expect(() => guard.canActivate(buildContext('wrong-token', { sig, ts }))).toThrow(UnauthorizedException);
  });

  it('rejects when SVC_INTERNAL_TOKEN is not set', () => {
    delete process.env.SVC_INTERNAL_TOKEN;
    expect(() => guard.canActivate(buildValidContext())).toThrow(UnauthorizedException);
  });

  it('rejects when HMAC headers are missing', () => {
    const ctx = buildContext(REAL_TOKEN);
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects when HMAC signature is wrong', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const ctx = buildContext(REAL_TOKEN, { ts, sig: 'badbadbadbad' });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects when timestamp is expired', () => {
    const ts = String(Math.floor(Date.now() / 1000) - 60);
    const sig = signHmac(REAL_TOKEN, 'POST', DEFAULT_PATH, ts);
    const ctx = buildContext(REAL_TOKEN, { ts, sig });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  // M19: the runner signs over the pathname only. svc must verify against the
  // pathname, stripping any query string from request.url so the canonical
  // signed value matches the runner's.
  it('accepts a request whose URL has a query string when the signature is over the pathname only', () => {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = signHmac(REAL_TOKEN, 'POST', DEFAULT_PATH, ts);
    const ctx = buildContext(REAL_TOKEN, { ts, sig, url: `${DEFAULT_PATH}?cacheBust=123&x=y` });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('does not let an attacker alter the signed material by appending a query string', () => {
    // Signature computed over pathname+query would NOT match, proving the guard
    // canonicalizes to the pathname rather than trusting the raw URL.
    const ts = String(Math.floor(Date.now() / 1000));
    const sigOverFullUrl = signHmac(REAL_TOKEN, 'POST', `${DEFAULT_PATH}?evil=1`, ts);
    const ctx = buildContext(REAL_TOKEN, { ts, sig: sigOverFullUrl, url: `${DEFAULT_PATH}?evil=1` });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });
});
