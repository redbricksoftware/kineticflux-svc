import { assertMailProductionConfig } from './mailStartupAssertions.js';

describe('assertMailProductionConfig', () => {
  const orig = process.env;
  afterEach(() => {
    process.env = orig;
  });

  it('production + unset MAILER_PROVIDER throws', () => {
    process.env = { ...orig, NODE_ENV: 'production' };
    delete process.env.MAILER_PROVIDER;
    expect(() => assertMailProductionConfig()).toThrow(/MAILER_PROVIDER/);
  });

  it('production + MAILER_PROVIDER=log throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', MAILER_PROVIDER: 'log' };
    expect(() => assertMailProductionConfig()).toThrow(/log mailer/i);
  });

  it('production + MAILER_PROVIDER=smtp passes', () => {
    process.env = { ...orig, NODE_ENV: 'production', MAILER_PROVIDER: 'smtp' };
    expect(() => assertMailProductionConfig()).not.toThrow();
  });

  it('non-production skips assertions', () => {
    process.env = { ...orig, NODE_ENV: 'development' };
    delete process.env.MAILER_PROVIDER;
    expect(() => assertMailProductionConfig()).not.toThrow();
  });
});
