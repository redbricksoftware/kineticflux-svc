import { assertVaultProductionConfig } from './vaultStartupAssertions.js';

describe('assertVaultProductionConfig', () => {
  const orig = process.env;
  afterEach(() => {
    // Restore env by reassigning individual vars touched by tests
    process.env = orig;
  });

  it('production + http URL throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', VAULT_ADDR: 'http://x', VAULT_AUTH_METHOD: 'approle' };
    expect(() => assertVaultProductionConfig()).toThrow(/https/);
  });

  it('production + token method throws', () => {
    process.env = { ...orig, NODE_ENV: 'production', VAULT_ADDR: 'https://x', VAULT_AUTH_METHOD: 'token' };
    expect(() => assertVaultProductionConfig()).toThrow(/approle/);
  });

  it('production + AppRole + leftover VAULT_TOKEN throws', () => {
    process.env = {
      ...orig,
      NODE_ENV: 'production',
      VAULT_ADDR: 'https://x',
      VAULT_AUTH_METHOD: 'approle',
      VAULT_TOKEN: 'leftover',
    };
    expect(() => assertVaultProductionConfig()).toThrow(/VAULT_TOKEN/);
  });

  it('production + AppRole + no VAULT_TOKEN passes', () => {
    process.env = { ...orig, NODE_ENV: 'production', VAULT_ADDR: 'https://x', VAULT_AUTH_METHOD: 'approle' };
    delete process.env.VAULT_TOKEN;
    expect(() => assertVaultProductionConfig()).not.toThrow();
  });

  it('non-production skips assertions', () => {
    process.env = { ...orig, NODE_ENV: 'development', VAULT_ADDR: 'http://x', VAULT_TOKEN: 'dev' };
    expect(() => assertVaultProductionConfig()).not.toThrow();
  });
});
