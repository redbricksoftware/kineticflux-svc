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

  it('production + http to a container that INTERNAL_HTTP_HOSTS names passes, and to no other', () => {
    process.env = { ...orig, NODE_ENV: 'production', VAULT_ADDR: 'http://vault:8200', VAULT_AUTH_METHOD: 'approle', INTERNAL_HTTP_HOSTS: 'vault' };
    delete process.env.VAULT_TOKEN;
    expect(() => assertVaultProductionConfig()).not.toThrow();
    process.env.VAULT_ADDR = 'http://vault.example.com:8200';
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

  // SVC-SEC-010: the old gate was `NODE_ENV !== 'production'` so it early-returned
  // for staging — a deployed env the codebase otherwise treats as production-like
  // (isDeployedEnv/isProductionLike) — leaving a staging deploy free to boot with
  // http:// VAULT_ADDR, VAULT_AUTH_METHOD=token, and a leftover VAULT_TOKEN.
  it('[SVC-SEC-010] staging (a deployed env) is enforced, not skipped — http URL throws', () => {
    process.env = { ...orig, NODE_ENV: 'staging', VAULT_ADDR: 'http://x', VAULT_AUTH_METHOD: 'approle' };
    expect(() => assertVaultProductionConfig()).toThrow(/https/);
  });

  it('[SVC-SEC-010] staging + token auth method throws', () => {
    process.env = { ...orig, NODE_ENV: 'staging', VAULT_ADDR: 'https://x', VAULT_AUTH_METHOD: 'token' };
    expect(() => assertVaultProductionConfig()).toThrow(/approle/);
  });

  it('[SVC-SEC-010] staging + leftover VAULT_TOKEN throws', () => {
    process.env = { ...orig, NODE_ENV: 'staging', VAULT_ADDR: 'https://x', VAULT_AUTH_METHOD: 'approle', VAULT_TOKEN: 'leftover' };
    expect(() => assertVaultProductionConfig()).toThrow(/VAULT_TOKEN/);
  });

  it('[SVC-SEC-010] staging + correct AppRole config passes', () => {
    process.env = { ...orig, NODE_ENV: 'staging', VAULT_ADDR: 'https://x', VAULT_AUTH_METHOD: 'approle' };
    delete process.env.VAULT_TOKEN;
    expect(() => assertVaultProductionConfig()).not.toThrow();
  });

  it('[SVC-SEC-009 family] an unset NODE_ENV fails SAFE — assertions run rather than silently skip', () => {
    process.env = { ...orig, VAULT_ADDR: 'http://x', VAULT_AUTH_METHOD: 'approle' };
    delete process.env.NODE_ENV;
    expect(() => assertVaultProductionConfig()).toThrow(/https/);
  });
});
