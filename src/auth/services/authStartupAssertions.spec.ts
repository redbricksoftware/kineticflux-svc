import { assertAuthProductionConfig } from './authStartupAssertions.js';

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

  it('production + valid secrets and WEB_ORIGIN passes', () => {
    prodEnv();
    expect(() => assertAuthProductionConfig()).not.toThrow();
  });

  it('non-production skips assertions', () => {
    process.env = { ...orig, NODE_ENV: 'development' };
    delete process.env.JWT_ACCESS_SECRET;
    delete process.env.JWT_REFRESH_SECRET;
    delete process.env.WEB_ORIGIN;
    expect(() => assertAuthProductionConfig()).not.toThrow();
  });
});
