import { MetricsScrapeGuard } from './metricsScrape.guard.js';
import { UnauthorizedException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';

const REAL_TOKEN = 'test-metrics-scrape-token-abc123';

function buildContext(overrides: { authorization?: string; ip?: string } = {}): ExecutionContext {
  const headers: Record<string, string | undefined> = {};
  if (overrides.authorization !== undefined) headers.authorization = overrides.authorization;
  const request = { headers, ip: overrides.ip ?? '10.0.0.5' };
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

describe('MetricsScrapeGuard', () => {
  let guard: MetricsScrapeGuard;
  let savedToken: string | undefined;
  let savedNodeEnv: string | undefined;

  beforeEach(() => {
    guard = new MetricsScrapeGuard();
    savedToken = process.env.METRICS_SCRAPE_TOKEN;
    savedNodeEnv = process.env.NODE_ENV;
  });

  afterEach(() => {
    if (savedToken !== undefined) process.env.METRICS_SCRAPE_TOKEN = savedToken;
    else delete process.env.METRICS_SCRAPE_TOKEN;
    if (savedNodeEnv !== undefined) process.env.NODE_ENV = savedNodeEnv;
    else delete process.env.NODE_ENV;
  });

  it('accepts a request bearing the configured token', () => {
    process.env.METRICS_SCRAPE_TOKEN = REAL_TOKEN;
    const ctx = buildContext({ authorization: `Bearer ${REAL_TOKEN}` });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('rejects a request bearing the wrong token', () => {
    process.env.METRICS_SCRAPE_TOKEN = REAL_TOKEN;
    const ctx = buildContext({ authorization: 'Bearer some-other-token' });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects a request bearing a token of different length (no timing-safe crash)', () => {
    process.env.METRICS_SCRAPE_TOKEN = REAL_TOKEN;
    const ctx = buildContext({ authorization: 'Bearer short' });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects a request with a missing Authorization header', () => {
    process.env.METRICS_SCRAPE_TOKEN = REAL_TOKEN;
    const ctx = buildContext();
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('rejects a request with a malformed (non-Bearer) Authorization header', () => {
    process.env.METRICS_SCRAPE_TOKEN = REAL_TOKEN;
    const ctx = buildContext({ authorization: `Basic ${REAL_TOKEN}` });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  // ADR hard requirement (SSE-scaling ADR §5): METRICS_SCRAPE_TOKEN must never
  // be derived from or defaulted to SVC_INTERNAL_TOKEN / JWT_ACCESS_SECRET.
  it('does NOT fall back to SVC_INTERNAL_TOKEN or JWT_ACCESS_SECRET when unset', () => {
    delete process.env.METRICS_SCRAPE_TOKEN;
    process.env.NODE_ENV = 'test';
    const savedInternal = process.env.SVC_INTERNAL_TOKEN;
    const savedJwt = process.env.JWT_ACCESS_SECRET;
    process.env.SVC_INTERNAL_TOKEN = 'the-internal-runner-token';
    process.env.JWT_ACCESS_SECRET = 'the-jwt-signing-key';
    try {
      const ctx = buildContext({ authorization: 'Bearer the-internal-runner-token' });
      expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
      const ctx2 = buildContext({ authorization: 'Bearer the-jwt-signing-key' });
      expect(() => guard.canActivate(ctx2)).toThrow(UnauthorizedException);
    } finally {
      if (savedInternal !== undefined) process.env.SVC_INTERNAL_TOKEN = savedInternal;
      else delete process.env.SVC_INTERNAL_TOKEN;
      if (savedJwt !== undefined) process.env.JWT_ACCESS_SECRET = savedJwt;
      else delete process.env.JWT_ACCESS_SECRET;
    }
  });

  it('fail-closed: rejects ALL requests in a deployed env (NODE_ENV=production) when METRICS_SCRAPE_TOKEN is unset', () => {
    delete process.env.METRICS_SCRAPE_TOKEN;
    process.env.NODE_ENV = 'production';
    // Even the fixed dev default must not work once the env is deployed.
    const ctx = buildContext({ authorization: 'Bearer dev-metrics-scrape-token' });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('[fail-safe allowlist] rejects ALL requests when NODE_ENV is UNSET and METRICS_SCRAPE_TOKEN is unset (unset counts as deployed)', () => {
    delete process.env.METRICS_SCRAPE_TOKEN;
    delete process.env.NODE_ENV;
    const ctx = buildContext({ authorization: 'Bearer dev-metrics-scrape-token' });
    expect(() => guard.canActivate(ctx)).toThrow(UnauthorizedException);
  });

  it('uses a fixed dev default when unset in a non-deployed env (NODE_ENV=test)', () => {
    delete process.env.METRICS_SCRAPE_TOKEN;
    process.env.NODE_ENV = 'test';
    const ctx = buildContext({ authorization: 'Bearer dev-metrics-scrape-token' });
    expect(guard.canActivate(ctx)).toBe(true);
  });

  it('uses a fixed dev default when unset in a non-deployed env (NODE_ENV=development)', () => {
    delete process.env.METRICS_SCRAPE_TOKEN;
    process.env.NODE_ENV = 'development';
    const ctx = buildContext({ authorization: 'Bearer dev-metrics-scrape-token' });
    expect(guard.canActivate(ctx)).toBe(true);
  });
});
