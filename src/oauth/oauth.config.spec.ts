import { assertMcpOauthSigningSecret, assertOauthProductionConfig, canonicalServerUrl, getMcpOauthSigningSecret, getPublicBaseUrl, getWebBaseUrl, parseCanonicalServerUrl } from './oauth.config.js';

/**
 * Tests for the pure OAuth 2.1 AS/RS config readers (program C task 4).
 * Mirrors the env-reassignment convention in authStartupAssertions.spec.ts:
 * dev fallbacks are exercised with NODE_ENV=development, and the
 * production-throw path is exercised via a full `process.env = {...}`
 * reassignment restored in `afterEach`.
 */
describe('oauth.config', () => {
  const orig = process.env;
  afterEach(() => {
    process.env = orig;
  });

  describe('dev fallbacks', () => {
    beforeEach(() => {
      process.env = { ...orig, NODE_ENV: 'development' };
      delete process.env.PUBLIC_BASE_URL;
      delete process.env.WEB_BASE_URL;
      delete process.env.MCP_OAUTH_SIGNING_SECRET;
    });

    it('getPublicBaseUrl falls back to http://localhost:3000', () => {
      expect(getPublicBaseUrl()).toBe('http://localhost:3000');
    });

    it('getWebBaseUrl falls back to http://localhost:5173', () => {
      expect(getWebBaseUrl()).toBe('http://localhost:5173');
    });

    it('getMcpOauthSigningSecret falls back to dev-mcp-oauth-secret', () => {
      expect(getMcpOauthSigningSecret()).toBe('dev-mcp-oauth-secret');
    });

    it('an explicit env value wins over the dev fallback', () => {
      process.env.PUBLIC_BASE_URL = 'http://localhost:9999';
      expect(getPublicBaseUrl()).toBe('http://localhost:9999');
    });

    it('assertOauthProductionConfig is a no-op in dev', () => {
      expect(() => assertOauthProductionConfig()).not.toThrow();
    });
  });

  describe('production throws', () => {
    function prodEnv(overrides: Partial<NodeJS.ProcessEnv> = {}): void {
      process.env = {
        ...orig,
        NODE_ENV: 'production',
        PUBLIC_BASE_URL: 'https://api.kineticflux.io',
        WEB_BASE_URL: 'https://app.kineticflux.io',
        MCP_OAUTH_SIGNING_SECRET: 'a'.repeat(32),
        ...overrides,
      };
    }

    it('production + missing PUBLIC_BASE_URL throws', () => {
      prodEnv();
      delete process.env.PUBLIC_BASE_URL;
      expect(() => getPublicBaseUrl()).toThrow(/PUBLIC_BASE_URL/);
    });

    it('production + missing WEB_BASE_URL throws', () => {
      prodEnv();
      delete process.env.WEB_BASE_URL;
      expect(() => getWebBaseUrl()).toThrow(/WEB_BASE_URL/);
    });

    it('production + missing MCP_OAUTH_SIGNING_SECRET throws', () => {
      prodEnv();
      delete process.env.MCP_OAUTH_SIGNING_SECRET;
      expect(() => getMcpOauthSigningSecret()).toThrow(/MCP_OAUTH_SIGNING_SECRET/);
    });

    it('production + all three set does not throw', () => {
      prodEnv();
      expect(() => getPublicBaseUrl()).not.toThrow();
      expect(() => getWebBaseUrl()).not.toThrow();
      expect(() => getMcpOauthSigningSecret()).not.toThrow();
    });

    it('assertOauthProductionConfig throws when any one is missing', () => {
      prodEnv();
      delete process.env.WEB_BASE_URL;
      expect(() => assertOauthProductionConfig()).toThrow(/WEB_BASE_URL/);
    });

    it('assertOauthProductionConfig passes when all three are set', () => {
      prodEnv();
      expect(() => assertOauthProductionConfig()).not.toThrow();
    });

    it('staging is production-like: missing secret throws', () => {
      prodEnv({ NODE_ENV: 'staging' });
      delete process.env.MCP_OAUTH_SIGNING_SECRET;
      expect(() => getMcpOauthSigningSecret()).toThrow(/MCP_OAUTH_SIGNING_SECRET/);
    });
  });

  /**
   * SVC-SEC-124: MCP_OAUTH_SIGNING_SECRET signs the HS256 MCP OAuth
   * access/refresh tokens, so a weak/known/JWT-shared value enables offline
   * token forgery. `assertMcpOauthSigningSecret` mirrors assertJwtSecret
   * (min length + known-bad-literal) and adds a distinctness check vs
   * JWT_ACCESS_SECRET. All checks are prod-like-only; dev keeps the dev default.
   */
  describe('assertMcpOauthSigningSecret (SVC-SEC-124)', () => {
    const STRONG = 'M'.repeat(48);
    const OTHER_STRONG = 'J'.repeat(48);

    function prodEnv(overrides: Partial<NodeJS.ProcessEnv> = {}): void {
      process.env = {
        ...orig,
        NODE_ENV: 'production',
        PUBLIC_BASE_URL: 'https://api.kineticflux.io',
        WEB_BASE_URL: 'https://app.kineticflux.io',
        MCP_OAUTH_SIGNING_SECRET: STRONG,
        JWT_ACCESS_SECRET: OTHER_STRONG,
        ...overrides,
      };
    }

    it('is a no-op in dev even with a weak/dev-default secret', () => {
      process.env = { ...orig, NODE_ENV: 'development', MCP_OAUTH_SIGNING_SECRET: 'dev-mcp-oauth-secret', JWT_ACCESS_SECRET: 'dev-mcp-oauth-secret' };
      expect(() => assertMcpOauthSigningSecret()).not.toThrow();
    });

    it('rejects the public dev-default literal in production', () => {
      prodEnv({ MCP_OAUTH_SIGNING_SECRET: 'dev-mcp-oauth-secret' });
      expect(() => assertMcpOauthSigningSecret()).toThrow(/MCP_OAUTH_SIGNING_SECRET/);
    });

    it('rejects a generic known-bad literal (changeme) in production', () => {
      prodEnv({ MCP_OAUTH_SIGNING_SECRET: 'changeme' });
      expect(() => assertMcpOauthSigningSecret()).toThrow(/MCP_OAUTH_SIGNING_SECRET/);
    });

    it('rejects a too-short secret (< 32 chars) in production', () => {
      prodEnv({ MCP_OAUTH_SIGNING_SECRET: 'x'.repeat(31) });
      expect(() => assertMcpOauthSigningSecret()).toThrow(/at least 32/);
    });

    it('rejects a secret equal to JWT_ACCESS_SECRET (cross-domain key reuse)', () => {
      prodEnv({ MCP_OAUTH_SIGNING_SECRET: STRONG, JWT_ACCESS_SECRET: STRONG });
      expect(() => assertMcpOauthSigningSecret()).toThrow(/JWT_ACCESS_SECRET/);
    });

    it('accepts a strong secret distinct from JWT_ACCESS_SECRET', () => {
      prodEnv();
      expect(() => assertMcpOauthSigningSecret()).not.toThrow();
    });

    it('assertOauthProductionConfig enforces the strength+distinctness checks', () => {
      prodEnv({ MCP_OAUTH_SIGNING_SECRET: STRONG, JWT_ACCESS_SECRET: STRONG });
      expect(() => assertOauthProductionConfig()).toThrow(/JWT_ACCESS_SECRET/);
    });

    it('assertOauthProductionConfig passes with a strong, distinct secret', () => {
      prodEnv();
      expect(() => assertOauthProductionConfig()).not.toThrow();
    });
  });

  describe('canonicalServerUrl / parseCanonicalServerUrl', () => {
    const ORG_ID = '018f1a2b-3c4d-7e5f-8b9c-0d1e2f3a4b5c';
    const SLUG = 'hr-tools';

    beforeEach(() => {
      process.env = { ...orig, NODE_ENV: 'development' };
      delete process.env.PUBLIC_BASE_URL;
    });

    it('canonicalServerUrl builds the expected shape', () => {
      expect(canonicalServerUrl(ORG_ID, SLUG)).toBe(`http://localhost:3000/organizations/${ORG_ID}/mcp/${SLUG}`);
    });

    it('round-trips through parseCanonicalServerUrl', () => {
      const url = canonicalServerUrl(ORG_ID, SLUG);
      expect(parseCanonicalServerUrl(url)).toEqual({ organizationId: ORG_ID, slug: SLUG });
    });

    it('rejects a wrong host', () => {
      expect(parseCanonicalServerUrl(`https://evil.example.com/organizations/${ORG_ID}/mcp/${SLUG}`)).toBeNull();
    });

    it('rejects an extra path segment', () => {
      expect(parseCanonicalServerUrl(`http://localhost:3000/organizations/${ORG_ID}/mcp/${SLUG}/extra`)).toBeNull();
    });

    it('rejects a trailing slash', () => {
      expect(parseCanonicalServerUrl(`http://localhost:3000/organizations/${ORG_ID}/mcp/${SLUG}/`)).toBeNull();
    });

    it('rejects a query string', () => {
      expect(parseCanonicalServerUrl(`http://localhost:3000/organizations/${ORG_ID}/mcp/${SLUG}?x=1`)).toBeNull();
    });

    it('rejects a fragment', () => {
      expect(parseCanonicalServerUrl(`http://localhost:3000/organizations/${ORG_ID}/mcp/${SLUG}#frag`)).toBeNull();
    });

    it('rejects a malformed URL', () => {
      expect(parseCanonicalServerUrl('not a url')).toBeNull();
    });

    it('rejects a wrong literal path segment in place of "mcp"', () => {
      expect(parseCanonicalServerUrl(`http://localhost:3000/organizations/${ORG_ID}/notmcp/${SLUG}`)).toBeNull();
    });

    it('rejects a bare prefix with no organizationId/slug', () => {
      expect(parseCanonicalServerUrl('http://localhost:3000/organizations/')).toBeNull();
    });
  });
});
