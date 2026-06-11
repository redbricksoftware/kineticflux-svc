import { CORS_ALLOWED_HEADERS, GLOBAL_JSON_BODY_LIMIT, WEBHOOK_INGRESS_PREFIXES, WEBHOOK_JSON_BODY_LIMIT, resolveTrustProxy } from './httpHardening.js';

describe('resolveTrustProxy (L2 hardening)', () => {
  it('defaults to 1 hop when unset', () => {
    expect(resolveTrustProxy(undefined)).toBe(1);
  });

  it('maps the boolean presets', () => {
    expect(resolveTrustProxy('true')).toBe(true);
    expect(resolveTrustProxy('false')).toBe(false);
  });

  it('accepts a non-negative integer hop count', () => {
    expect(resolveTrustProxy('0')).toBe(0);
    expect(resolveTrustProxy('2')).toBe(2);
  });

  it('rejects a negative or fractional hop count', () => {
    expect(() => resolveTrustProxy('-1')).toThrow(/non-negative integer/);
    expect(() => resolveTrustProxy('1.5')).toThrow(/non-negative integer/);
  });

  it('accepts the named presets', () => {
    expect(resolveTrustProxy('loopback')).toBe('loopback');
    expect(resolveTrustProxy('loopback, linklocal, uniquelocal')).toBe('loopback, linklocal, uniquelocal');
  });

  it('accepts IPv4 / IPv6 / CIDR entries', () => {
    expect(resolveTrustProxy('10.0.0.0/8')).toBe('10.0.0.0/8');
    expect(resolveTrustProxy('192.168.1.1')).toBe('192.168.1.1');
    expect(resolveTrustProxy('::1')).toBe('::1');
    expect(resolveTrustProxy('fd00::/8')).toBe('fd00::/8');
    expect(resolveTrustProxy('loopback, 10.0.0.0/8')).toBe('loopback, 10.0.0.0/8');
  });

  it('throws on an unknown / hostile token', () => {
    expect(() => resolveTrustProxy('evil-subnet-name')).toThrow(/not a hop count/);
    expect(() => resolveTrustProxy('loopback, garbage')).toThrow(/not a hop count/);
  });

  it('throws when set but empty', () => {
    expect(() => resolveTrustProxy(',  ,')).toThrow(/TRUST_PROXY is set but empty/);
  });
});

describe('body-limit configuration (M1)', () => {
  it('keeps the global JSON cap at the documented 1mb default', () => {
    expect(GLOBAL_JSON_BODY_LIMIT).toBe('1mb');
  });

  it('allows webhook ingress up to 2mb', () => {
    expect(WEBHOOK_JSON_BODY_LIMIT).toBe('2mb');
  });

  it('scopes the wider cap to exactly the HMAC-authed ingress prefixes', () => {
    expect([...WEBHOOK_INGRESS_PREFIXES]).toEqual(['/webhooks', '/triggers/github/events', '/triggers/zendesk/events', '/triggers/slack/events']);
  });

  it('includes the Slack Events ingress path in the webhook body-size cap', () => {
    expect(WEBHOOK_INGRESS_PREFIXES).toContain('/triggers/slack/events');
  });
});

describe('CORS_ALLOWED_HEADERS (XC-jwt-cors-cookies-F1)', () => {
  // Standard headers needed by every request.
  it('includes Authorization', () => {
    expect(CORS_ALLOWED_HEADERS).toContain('Authorization');
  });

  it('includes Content-Type', () => {
    expect(CORS_ALLOWED_HEADERS).toContain('Content-Type');
  });

  // Custom headers required for impersonation writes on cross-origin deployments.
  // PlatformImpersonationReadOnlyGuard reads these; browser preflights block the
  // request if they are absent from allowedHeaders (svc-XC-jwt-cors-cookies-F1).
  it('includes X-Impersonation-Elevate (required by PlatformImpersonationReadOnlyGuard)', () => {
    expect(CORS_ALLOWED_HEADERS).toContain('X-Impersonation-Elevate');
  });

  it('includes X-Impersonation-Reason (required by PlatformImpersonationReadOnlyGuard)', () => {
    expect(CORS_ALLOWED_HEADERS).toContain('X-Impersonation-Reason');
  });

  it('includes X-Request-Id (propagated by web client + sse-gateway for tracing)', () => {
    expect(CORS_ALLOWED_HEADERS).toContain('X-Request-Id');
  });
});
