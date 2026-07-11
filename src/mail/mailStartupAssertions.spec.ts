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

  it('production + MAILER_PROVIDER=ses + AWS_REGION unset throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', MAILER_PROVIDER: 'ses', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' };
    delete process.env.AWS_REGION;
    expect(() => assertMailProductionConfig()).toThrow(/AWS_REGION/);
  });

  it('production + MAILER_PROVIDER=ses + AWS_REGION set but MAIL_FROM_ADDRESS unset throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', MAILER_PROVIDER: 'ses', AWS_REGION: 'us-east-1' };
    delete process.env.MAIL_FROM_ADDRESS;
    expect(() => assertMailProductionConfig()).toThrow(/MAIL_FROM_ADDRESS/);
  });

  it('production + MAILER_PROVIDER=ses + both AWS_REGION and MAIL_FROM_ADDRESS set passes', () => {
    process.env = { ...orig, NODE_ENV: 'production', MAILER_PROVIDER: 'ses', AWS_REGION: 'us-east-1', MAIL_FROM_ADDRESS: 'noreply@kineticflux.com' };
    expect(() => assertMailProductionConfig()).not.toThrow();
  });

  it('non-production skips assertions', () => {
    process.env = { ...orig, NODE_ENV: 'development' };
    delete process.env.MAILER_PROVIDER;
    expect(() => assertMailProductionConfig()).not.toThrow();
  });
});
