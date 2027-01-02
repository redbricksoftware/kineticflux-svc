import { assertAuthProductionConfig, assertJwtSecret } from './authStartupAssertions.js';

describe('assertAuthProductionConfig', () => {
  const orig = process.env;
  afterEach(() => {
    process.env = orig;
  });

  function prodEnv(overrides: Partial<NodeJS.ProcessEnv> = {}): void {
    process.env = {
      ...orig,
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'a'.repeat(32),
      JWT_REFRESH_SECRET: 'b'.repeat(32),
      WEB_ORIGIN: 'https://app.kineticflux.io',
      SVC_INTERNAL_TOKEN: 'c'.repeat(32),
      ...overrides,
    };
  }

  it('production + missing JWT_ACCESS_SECRET throws', () => {
    prodEnv();
    delete process.env.JWT_ACCESS_SECRET;
    expect(() => assertAuthProductionConfig()).toThrow(/JWT_ACCESS_SECRET/);
  });

  it('production + missing JWT_REFRESH_SECRET throws', () => {
    prodEnv();
    delete process.env.JWT_REFRESH_SECRET;
    expect(() => assertAuthProductionConfig()).toThrow(/JWT_REFRESH_SECRET/);
  });

  it('production + known-bad literal throws', () => {
    prodEnv({ JWT_ACCESS_SECRET: 'dev-access-secret' });
    expect(() => assertAuthProductionConfig()).toThrow(/insecure default/i);
  });

  it('production + "changeme" literal throws', () => {
    prodEnv({ JWT_ACCESS_SECRET: 'changeme' });
    expect(() => assertAuthProductionConfig()).toThrow(/insecure default/i);
  });

  it('production + short secret throws', () => {
    prodEnv({ JWT_ACCESS_SECRET: 'short' });
    expect(() => assertAuthProductionConfig()).toThrow(/at least 32/);
  });

  it('production + missing WEB_ORIGIN throws', () => {
    prodEnv();
    delete process.env.WEB_ORIGIN;
    expect(() => assertAuthProductionConfig()).toThrow(/WEB_ORIGIN must be set/);
  });

  it('takes http in production only for an installation that is used at http://localhost', () => {
    prodEnv({ WEB_ORIGIN: 'http://localhost:8080', PUBLIC_URL: 'http://localhost:8080' });
    expect(() => assertAuthProductionConfig()).not.toThrow();
    prodEnv({ WEB_ORIGIN: 'http://localhost:8080', PUBLIC_URL: undefined });
    expect(() => assertAuthProductionConfig()).toThrow(/WEB_ORIGIN/);
    prodEnv({ WEB_ORIGIN: 'http://flows.example.com', PUBLIC_URL: 'http://flows.example.com' });
    expect(() => assertAuthProductionConfig()).toThrow(/WEB_ORIGIN/);
  });

  it('production + wildcard WEB_ORIGIN throws', () => {
    prodEnv({ WEB_ORIGIN: '*' });
    expect(() => assertAuthProductionConfig()).toThrow(/must not be "\*"/);
  });

  it('production + http WEB_ORIGIN throws', () => {
    prodEnv({ WEB_ORIGIN: 'http://app.kineticflux.io' });
    expect(() => assertAuthProductionConfig()).toThrow(/must use https/);
  });

  it('production + WEB_ORIGIN with trailing slash throws', () => {
    prodEnv({ WEB_ORIGIN: 'https://app.kineticflux.io/' });
    expect(() => assertAuthProductionConfig()).toThrow(/trailing slash/);
  });

  it('production + WEB_ORIGIN with path throws', () => {
    prodEnv({ WEB_ORIGIN: 'https://app.kineticflux.io/foo' });
    expect(() => assertAuthProductionConfig()).toThrow(/no path component/);
  });

  it('production + WEB_ORIGIN with query string throws', () => {
    prodEnv({ WEB_ORIGIN: 'https://app.kineticflux.io?x=1' });
    expect(() => assertAuthProductionConfig()).toThrow(/no query string or fragment/);
  });

  it('production + malformed WEB_ORIGIN throws', () => {
    prodEnv({ WEB_ORIGIN: 'not a url' });
    expect(() => assertAuthProductionConfig()).toThrow(/valid URL/);
  });

  it('production + missing SVC_INTERNAL_TOKEN throws', () => {
    prodEnv();
    delete process.env.SVC_INTERNAL_TOKEN;
    expect(() => assertAuthProductionConfig()).toThrow(/SVC_INTERNAL_TOKEN/);
  });

  it('production + short SVC_INTERNAL_TOKEN throws', () => {
    prodEnv({ SVC_INTERNAL_TOKEN: 'short' });
    expect(() => assertAuthProductionConfig()).toThrow(/SVC_INTERNAL_TOKEN must be at least 32/);
  });

  it('production + short SVC_INTERNAL_TOKEN_PREVIOUS throws; one that is long enough, empty or absent passes (006-03)', () => {
    prodEnv({ SVC_INTERNAL_TOKEN_PREVIOUS: 'short' });
    expect(() => assertAuthProductionConfig()).toThrow(/SVC_INTERNAL_TOKEN_PREVIOUS must be at least 32/);
    for (const value of ['d'.repeat(32), '']) {
      prodEnv({ SVC_INTERNAL_TOKEN_PREVIOUS: value });
      expect(() => assertAuthProductionConfig()).not.toThrow();
    }
  });

  it.each(['SSE_GATEWAY_INTERNAL_TOKEN', 'SSE_GATEWAY_INTERNAL_TOKEN_PREVIOUS'])('production + short %s throws; without one svc starts (006-03)', (name) => {
    prodEnv({ [name]: 'short' });
    expect(() => assertAuthProductionConfig()).toThrow(`${name} must be at least 32`);
    prodEnv({ [name]: '' });
    expect(() => assertAuthProductionConfig()).not.toThrow();
  });

  it('production + valid secrets, WEB_ORIGIN and SVC_INTERNAL_TOKEN passes', () => {
    prodEnv();
    expect(() => assertAuthProductionConfig()).not.toThrow();
  });

  it('staging is production-like: missing SVC_INTERNAL_TOKEN throws', () => {
    prodEnv({ NODE_ENV: 'staging' });
    delete process.env.SVC_INTERNAL_TOKEN;
    expect(() => assertAuthProductionConfig()).toThrow(/SVC_INTERNAL_TOKEN/);
  });

  it('non-production skips assertions', () => {
    process.env = { ...orig, NODE_ENV: 'development' };
    delete process.env.JWT_ACCESS_SECRET;
    delete process.env.JWT_REFRESH_SECRET;
    delete process.env.WEB_ORIGIN;
    delete process.env.SVC_INTERNAL_TOKEN;
    expect(() => assertAuthProductionConfig()).not.toThrow();
  });

  // ─── svc-auth-rbac-8: validate the RESOLVED value, not raw process.env ────────

  describe('resolved-value validation (svc-auth-rbac-8)', () => {
    it('validates the secret PARAMS over process.env — passed-in bad literal throws even when env is fine', () => {
      // The env has a perfectly good JWT_ACCESS_SECRET, but the value the DI
      // factory actually resolved (passed as the first arg) is the insecure
      // default. The assertion must catch the value that will be INJECTED.
      prodEnv();
      expect(() => assertAuthProductionConfig('dev-access-secret', process.env.JWT_REFRESH_SECRET)).toThrow(/insecure default/i);
    });

    it('divergence case: ConfigService value blank while env is set still throws (validates the injected value)', () => {
      prodEnv();
      // ConfigService resolved a blank value (e.g. a custom config source that
      // did not populate it) — validating the resolved value catches it even
      // though process.env.JWT_ACCESS_SECRET is a strong secret. An empty string
      // is a falsy resolved value, distinct from the omitted-arg default.
      expect(() => assertAuthProductionConfig('', process.env.JWT_REFRESH_SECRET)).toThrow(/JWT_ACCESS_SECRET/);
    });

    it('assertJwtSecret throws on a known-bad resolved value in production', () => {
      prodEnv();
      expect(() => assertJwtSecret('JWT_ACCESS_SECRET', 'dev-access-secret')).toThrow(/insecure default/i);
    });

    it('assertJwtSecret throws on undefined resolved value in production', () => {
      prodEnv();
      expect(() => assertJwtSecret('JWT_REFRESH_SECRET', undefined)).toThrow(/JWT_REFRESH_SECRET/);
    });

    it('assertJwtSecret is a no-op in non-production (dev fallback secret allowed)', () => {
      process.env = { ...orig, NODE_ENV: 'development' };
      expect(() => assertJwtSecret('JWT_ACCESS_SECRET', undefined)).not.toThrow();
      expect(() => assertJwtSecret('JWT_ACCESS_SECRET', 'dev-access-secret')).not.toThrow();
    });
  });
});
