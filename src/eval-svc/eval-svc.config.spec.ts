import { evalSvcConfig } from './eval-svc.config.js';
import { EVAL_SVC_SSE_ACTIVE_TTL_S } from './eval-svc.constants.js';

describe('evalSvcConfig (W13 deployed-env fail-fast)', () => {
  const orig = { ...process.env };
  afterEach(() => {
    process.env = { ...orig };
  });

  // svc-050-02: five minutes ended the live updates of every longer run.
  it('keeps a stream open for as long as eval-svc does, and the counter of the streams for longer', () => {
    delete process.env.EVAL_SVC_SSE_MAX_DURATION_MS;
    process.env.NODE_ENV = 'test';
    const { sseMaxDurationMs } = evalSvcConfig();
    expect(sseMaxDurationMs).toBe(30 * 60_000);
    expect(EVAL_SVC_SSE_ACTIVE_TTL_S * 1000).toBeGreaterThan(sseMaxDurationMs);
  });

  it('does not throw when NODE_ENV=test and EVAL_INTERNAL_TOKEN is unset', () => {
    process.env.NODE_ENV = 'test';
    delete process.env.EVAL_INTERNAL_TOKEN;
    expect(() => evalSvcConfig()).not.toThrow();
  });

  it('does not throw when NODE_ENV=development and EVAL_INTERNAL_TOKEN is unset', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.EVAL_INTERNAL_TOKEN;
    expect(() => evalSvcConfig()).not.toThrow();
  });

  it('needs no token in production when EVAL_SVC_ENABLED=false', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.EVAL_INTERNAL_TOKEN;
    process.env.EVAL_SVC_ENABLED = 'false';
    try {
      expect(() => evalSvcConfig()).not.toThrow();
    } finally {
      delete process.env.EVAL_SVC_ENABLED;
    }
  });

  it('throws when NODE_ENV=production and EVAL_INTERNAL_TOKEN is unset', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.EVAL_INTERNAL_TOKEN;
    expect(() => evalSvcConfig()).toThrow(/EVAL_INTERNAL_TOKEN is required/);
  });

  it('throws when NODE_ENV=staging and EVAL_INTERNAL_TOKEN is unset', () => {
    process.env.NODE_ENV = 'staging';
    delete process.env.EVAL_INTERNAL_TOKEN;
    expect(() => evalSvcConfig()).toThrow(/EVAL_INTERNAL_TOKEN is required/);
  });

  // SVC-SEC-009 (Phase-1 W2.1 review): isDeployedEnv() is a fail-safe
  // allowlist — only an EXPLICIT, normalized NODE_ENV=development/test is
  // non-deployed. An UNSET NODE_ENV now counts as deployed, so config
  // resolution must throw here exactly like NODE_ENV=production, not
  // silently treat an unset NODE_ENV as the dev-only exemption.
  it('[SVC-SEC-009] throws when NODE_ENV is UNSET and EVAL_INTERNAL_TOKEN is unset', () => {
    delete process.env.NODE_ENV;
    delete process.env.EVAL_INTERNAL_TOKEN;
    expect(() => evalSvcConfig()).toThrow(/EVAL_INTERNAL_TOKEN is required/);
  });
});
