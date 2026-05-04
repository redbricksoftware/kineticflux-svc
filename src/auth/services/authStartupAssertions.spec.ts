import { assertAuthProductionConfig } from './authStartupAssertions';

describe('assertAuthProductionConfig', () => {
  const orig = process.env;
  afterEach(() => {
    process.env = orig;
  });

  it('production + missing JWT_ACCESS_SECRET throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', JWT_REFRESH_SECRET: 'a'.repeat(32) };
    delete process.env.JWT_ACCESS_SECRET;
    expect(() => assertAuthProductionConfig()).toThrow(/JWT_ACCESS_SECRET/);
  });

  it('production + missing JWT_REFRESH_SECRET throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', JWT_ACCESS_SECRET: 'a'.repeat(32) };
    delete process.env.JWT_REFRESH_SECRET;
    expect(() => assertAuthProductionConfig()).toThrow(/JWT_REFRESH_SECRET/);
  });

  it('production + known-bad literal throws', () => {
    process.env = {
      ...orig,
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'dev-access-secret',
      JWT_REFRESH_SECRET: 'a'.repeat(32),
    };
    expect(() => assertAuthProductionConfig()).toThrow(/insecure default/i);
  });

  it('production + "changeme" literal throws', () => {
    process.env = {
      ...orig,
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'changeme',
      JWT_REFRESH_SECRET: 'a'.repeat(32),
    };
    expect(() => assertAuthProductionConfig()).toThrow(/insecure default/i);
  });

  it('production + short secret throws', () => {
    process.env = {
      ...orig,
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'short',
      JWT_REFRESH_SECRET: 'a'.repeat(32),
    };
    expect(() => assertAuthProductionConfig()).toThrow(/at least 32/);
  });

  it('production + valid secrets passes', () => {
    process.env = {
      ...orig,
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'a'.repeat(32),
      JWT_REFRESH_SECRET: 'b'.repeat(32),
    };
    expect(() => assertAuthProductionConfig()).not.toThrow();
  });

  it('non-production skips assertions', () => {
    process.env = { ...orig, NODE_ENV: 'development' };
    delete process.env.JWT_ACCESS_SECRET;
    delete process.env.JWT_REFRESH_SECRET;
    expect(() => assertAuthProductionConfig()).not.toThrow();
  });
});
