import { isDeployedEnv } from './isDeployedEnv.js';

/**
 * SVC-SEC-009: `isDeployedEnv` used to be a fail-open DENYLIST — true only for
 * the exact strings 'production'/'staging', so an absent/misspelled/mis-cased
 * NODE_ENV silently fell through to the dev-relaxed branch (the SSRF carve-out
 * in fetchPinned/assertAssistBaseUrl). Fixed to a fail-safe ALLOWLIST:
 * relaxation ("not deployed") is permitted ONLY for an explicit,
 * normalized 'development'/'test'; every other value — including unset,
 * whitespace, or a typo — is treated as deployed (strict).
 */
describe('isDeployedEnv (SVC-SEC-009 fail-safe allowlist)', () => {
  const orig = process.env.NODE_ENV;
  afterEach(() => {
    if (orig === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = orig;
  });

  it('is NOT deployed for explicit development', () => {
    process.env.NODE_ENV = 'development';
    expect(isDeployedEnv()).toBe(false);
  });

  it('is NOT deployed for explicit test', () => {
    process.env.NODE_ENV = 'test';
    expect(isDeployedEnv()).toBe(false);
  });

  it('is deployed for production', () => {
    process.env.NODE_ENV = 'production';
    expect(isDeployedEnv()).toBe(true);
  });

  it('is deployed for staging', () => {
    process.env.NODE_ENV = 'staging';
    expect(isDeployedEnv()).toBe(true);
  });

  it('fails SAFE (deployed=true) when NODE_ENV is unset — closes the SVC-SEC-009 gap', () => {
    delete process.env.NODE_ENV;
    expect(isDeployedEnv()).toBe(true);
  });

  it('fails SAFE (deployed=true) on a misspelled value — closes the SVC-SEC-009 gap', () => {
    process.env.NODE_ENV = 'productoin';
    expect(isDeployedEnv()).toBe(true);
  });

  it('normalizes case — Development/TEST are still treated as non-deployed', () => {
    process.env.NODE_ENV = 'Development';
    expect(isDeployedEnv()).toBe(false);
    process.env.NODE_ENV = 'TEST';
    expect(isDeployedEnv()).toBe(false);
  });

  it('normalizes surrounding whitespace', () => {
    process.env.NODE_ENV = ' development ';
    expect(isDeployedEnv()).toBe(false);
    process.env.NODE_ENV = '\tstaging\n';
    expect(isDeployedEnv()).toBe(true);
  });

  it('treats a trailing-space typo like "staging " as still deployed (was the SVC-SEC-009 PoC)', () => {
    process.env.NODE_ENV = 'staging ';
    expect(isDeployedEnv()).toBe(true);
  });
});
