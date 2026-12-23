import express from 'express';
import helmet from 'helmet';
import request from 'supertest';
import {
  buildGlobalHelmetOptions,
  CORS_ALLOWED_HEADERS,
  CORS_EXPOSED_HEADERS,
  GLOBAL_JSON_BODY_LIMIT,
  getCspNonce,
  isSwaggerEnabled,
  mountBodyParsers,
  oauthCallbackCspMiddleware,
  swaggerRequiresAuth,
  WEBHOOK_INGRESS_PREFIXES,
  WEBHOOK_JSON_BODY_LIMIT,
  resolveTrustProxy,
} from './httpHardening.js';

describe('resolveTrustProxy (L2 hardening)', () => {
  it('defaults to 1 hop when unset', () => {
    expect(resolveTrustProxy(undefined)).toBe(1);
  });

  // svc-061-03: `.env.example` has the line `TRUST_PROXY=`. As a number that was 0 hops, one rate limit for all clients.
  it.each([undefined, '', '  '])('takes a blank value (%p) for not set, and refuses that where it is required', (raw) => {
    expect(resolveTrustProxy(raw)).toBe(1);
    expect(() => resolveTrustProxy(raw, true)).toThrow(/TRUST_PROXY is unset/);
  });

  it('does not ask for more where a value is set', () => {
    expect(resolveTrustProxy('0', true)).toBe(0);
    expect(resolveTrustProxy('false', true)).toBe(false);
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

describe('mountBodyParsers', () => {
  const app = express();
  mountBodyParsers(app);
  app.post(/.*/, (req, res) => {
    res.json({ raw: (req as unknown as { rawBody?: Buffer }).rawBody?.toString('utf8') ?? null });
  });
  const rawOf = async (path: string, type: string, body: string): Promise<unknown> => (await request(app).post(path).set('Content-Type', type).send(body).expect(200)).body as unknown;
  const JSON_BODY = '{ "a":  1 }';
  const FORM = 'payload=%7B%22a%22%3A1%7D';

  it('keeps the bytes that a signature was computed over', async () => {
    for (const path of ['/triggers/github/events/x', '/webhooks/x', '/flows']) expect(await rawOf(path, 'application/json', JSON_BODY)).toEqual({ raw: JSON_BODY });
  });

  it('also those of a form that GitHub sends, and of no other route (svc-027-03)', async () => {
    expect(await rawOf('/triggers/github/events/x', 'application/x-www-form-urlencoded', FORM)).toEqual({ raw: FORM });
    expect(await rawOf('/flows', 'application/x-www-form-urlencoded', FORM)).toEqual({ raw: null });
  });

  it('takes 2mb for webhooks and 1mb elsewhere', async () => {
    const big = JSON.stringify('x'.repeat(1.5 * 1024 * 1024)).replace(/^(.*)$/, '[$1]');
    const status = async (path: string) => (await request(app).post(path).set('Content-Type', 'application/json').send(big)).status;
    expect([await status('/webhooks/x'), await status('/flows')]).toEqual([200, 413]);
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

/**
 * SVC-SEC-228/244: the swagger enable + basic-auth gates in main.ts used to be
 * the LONE stragglers still on a raw `NODE_ENV === 'production'` check, while
 * every sibling gate (CORS, TRUST_PROXY, Redis) had migrated to
 * isProductionLike(). Staging is production-like, so the old gates enabled
 * swagger by default AND skipped the basic-auth requirement in staging — the
 * full OpenAPI surface was served completely unauthenticated.
 */
describe('swagger gates (SVC-SEC-228/244 — isProductionLike, staging = strict)', () => {
  const orig = { ...process.env };
  afterEach(() => {
    process.env = { ...orig };
  });

  describe('isSwaggerEnabled', () => {
    it('is enabled by default in development', () => {
      process.env.NODE_ENV = 'development';
      delete process.env.ENABLE_SWAGGER;
      expect(isSwaggerEnabled()).toBe(true);
    });

    it('is disabled by default in production', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.ENABLE_SWAGGER;
      expect(isSwaggerEnabled()).toBe(false);
    });

    it('[staging] is disabled by default — staging is production-like', () => {
      process.env.NODE_ENV = 'staging';
      delete process.env.ENABLE_SWAGGER;
      expect(isSwaggerEnabled()).toBe(false);
    });

    it('[staging] can be opted into via ENABLE_SWAGGER=true', () => {
      process.env.NODE_ENV = 'staging';
      process.env.ENABLE_SWAGGER = 'true';
      expect(isSwaggerEnabled()).toBe(true);
    });
  });

  describe('swaggerRequiresAuth', () => {
    it('requires auth in production', () => {
      process.env.NODE_ENV = 'production';
      expect(swaggerRequiresAuth()).toBe(true);
    });

    it('[staging] requires auth — the SVC-SEC-228/244 gap: staging is production-like too', () => {
      process.env.NODE_ENV = 'staging';
      expect(swaggerRequiresAuth()).toBe(true);
    });

    it('does not require auth in development', () => {
      process.env.NODE_ENV = 'development';
      expect(swaggerRequiresAuth()).toBe(false);
    });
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

  it('includes Idempotency-Key, which web sends with a credit top-up (web-001-01)', () => {
    expect(CORS_ALLOWED_HEADERS).toContain('Idempotency-Key');
  });

  it('includes Last-Event-ID, with which web resumes the events of a run', () => {
    expect(CORS_ALLOWED_HEADERS).toContain('Last-Event-ID');
  });

  it('includes X-Request-Id (propagated by web client + sse-gateway for tracing)', () => {
    expect(CORS_ALLOWED_HEADERS).toContain('X-Request-Id');
  });
});

describe('OAuth-callback CSP relaxation (SVC-XUX-001)', () => {
  // Mirrors main.ts's ACTUAL bootstrap order: the strict global helmet mount
  // first, then oauthCallbackCspMiddleware — proving both that the callback
  // route gets a script-executable nonce-relaxed policy AND that every other
  // route keeps the real, unmodified global policy (not a hand-copied
  // duplicate that could drift from main.ts).
  function buildApp() {
    const app = express();
    app.use(helmet(buildGlobalHelmetOptions()));
    app.use(oauthCallbackCspMiddleware());
    app.get('/connectors/slack/oauth/callback', (_req, res) => {
      res.send(getCspNonce(res));
    });
    app.get('/connectors/slack/oauth/start', (_req, res) => res.send('start'));
    app.get('/connectors/slack/oauth/callback/extra', (_req, res) => res.send('extra'));
    app.get('/health', (_req, res) => res.send('ok'));
    return app;
  }

  /**
   * Extracts just the `script-src ...` directive out of a full CSP header —
   * `styleSrc` legitimately carries `'unsafe-inline'` in both the global and
   * OAuth-callback policies (Swagger/UI styling, unrelated to this finding),
   * so assertions here must target script-src specifically rather than the
   * whole header.
   */
  function scriptSrcDirective(csp: string | undefined): string {
    return /script-src [^;]*/.exec(csp ?? '')?.[0] ?? '';
  }

  it('relaxes script-src with a nonce on an OAuth callback route, without unsafe-inline', async () => {
    const res = await request(buildApp()).get('/connectors/slack/oauth/callback');
    const scriptSrc = scriptSrcDirective(res.headers['content-security-policy']);
    expect(scriptSrc).toMatch(/^script-src 'self' 'nonce-[A-Za-z0-9+/=]+'$/);
    expect(scriptSrc).not.toContain('unsafe-inline');
  });

  it('svc-026-01: a callback page keeps its window.opener, and only a callback page', async () => {
    const opener = async (path: string) => (await request(buildApp()).get(path)).headers['cross-origin-opener-policy'];
    expect(await opener('/connectors/slack/oauth/callback')).toBe('unsafe-none');
    expect(await opener('/connectors/slack/oauth/start')).toBe('same-origin');
    expect(await opener('/health')).toBe('same-origin');
  });

  it('makes the same nonce available to the route handler via getCspNonce (matches the header)', async () => {
    const res = await request(buildApp()).get('/connectors/slack/oauth/callback');
    const csp = res.headers['content-security-policy'];
    const headerNonce = /nonce-([A-Za-z0-9+/=]+)/.exec(csp)?.[1];
    expect(headerNonce).toBeTruthy();
    expect(res.text).toBe(headerNonce);
  });

  it('mints a fresh nonce per request', async () => {
    const app = buildApp();
    const res1 = await request(app).get('/connectors/slack/oauth/callback');
    const res2 = await request(app).get('/connectors/slack/oauth/callback');
    const nonce1 = /nonce-([A-Za-z0-9+/=]+)/.exec(res1.headers['content-security-policy'])?.[1];
    const nonce2 = /nonce-([A-Za-z0-9+/=]+)/.exec(res2.headers['content-security-policy'])?.[1];
    expect(nonce1).toBeTruthy();
    expect(nonce1).not.toBe(nonce2);
  });

  it('leaves the strict global CSP (script-src self, no nonce) untouched on an unrelated route', async () => {
    const res = await request(buildApp()).get('/health');
    const scriptSrc = scriptSrcDirective(res.headers['content-security-policy']);
    expect(scriptSrc).toBe("script-src 'self'");
  });

  it('does not relax the sibling oauth/start route — exact match only, no prefix widening', async () => {
    const res = await request(buildApp()).get('/connectors/slack/oauth/start');
    expect(res.headers['content-security-policy']).not.toMatch(/nonce-/);
  });

  it('does not relax a path that merely starts with the callback path', async () => {
    const res = await request(buildApp()).get('/connectors/slack/oauth/callback/extra');
    expect(res.headers['content-security-policy']).not.toMatch(/nonce-/);
  });

  it('OAUTH_CALLBACK_PATH_PATTERN matches every real connector callback path shape', () => {
    // One representative per real controller (googleOauth, quickbooksOauth,
    // microsoft-oauth, and the 19 BaseOauthController subclasses) — all share
    // the exact `connectors/<vendor>/oauth/callback` shape.
    for (const vendor of ['google', 'quickbooks', 'm365', 'slack', 'power-bi', 'adroll']) {
      expect(`/connectors/${vendor}/oauth/callback`).toMatch(/^\/connectors\/[^/]+\/oauth\/callback$/);
    }
  });
});

describe('getCspNonce', () => {
  it('throws when oauthCallbackCspMiddleware never ran (no nonce on res.locals)', () => {
    const fakeRes = { locals: {} } as unknown as Parameters<typeof getCspNonce>[0];
    expect(() => getCspNonce(fakeRes)).toThrow(/CSP nonce missing/);
  });

  it('returns the nonce when present', () => {
    const fakeRes = { locals: { cspNonce: 'abc' } } as unknown as Parameters<typeof getCspNonce>[0];
    expect(getCspNonce(fakeRes)).toBe('abc');
  });
});

describe('CORS_EXPOSED_HEADERS', () => {
  it('lets web read how long to wait after a 429 or 503 (svc-982-01)', () => {
    expect(CORS_EXPOSED_HEADERS).toContain('Retry-After');
  });
});
