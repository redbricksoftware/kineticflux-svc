import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';
import { assertRecognizedNodeEnv, RECOGNIZED_NODE_ENVS } from './assertRecognizedNodeEnv.js';
import { isDeployedEnv } from './isDeployedEnv.js';

describe('assertRecognizedNodeEnv (SVC-SEC-133)', () => {
  const ORIGINAL = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = ORIGINAL;
  });

  it.each([...RECOGNIZED_NODE_ENVS])('accepts %s', (value) => {
    expect(() => assertRecognizedNodeEnv(value)).not.toThrow();
  });

  it.each(['Production', 'PRODUCTION', ' staging ', 'Development', 'TEST'])('accepts %s — normalization matches isProductionLike / isDeployedEnv (trim + lowercase)', (value) => {
    expect(() => assertRecognizedNodeEnv(value)).not.toThrow();
  });

  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['prod (the common misspelling)', 'prod'],
    ['prd', 'prd'],
    ['stage', 'stage'],
    ['dev', 'dev'],
    ['produciton (typo)', 'produciton'],
  ])('refuses to boot on %s', (_label, value) => {
    expect(() => assertRecognizedNodeEnv(value)).toThrow(/FATAL/);
  });

  it('refuses to boot when NODE_ENV is genuinely unset (omitted from the deploy manifest)', () => {
    // Must go through process.env, not an explicit `undefined` argument: the
    // default parameter treats an explicit `undefined` as "no argument" and
    // falls back to process.env, so passing undefined would silently test
    // whatever the runner's NODE_ENV happens to be ('test' under jest).
    delete process.env.NODE_ENV;
    expect(() => assertRecognizedNodeEnv()).toThrow(/FATAL/);
    expect(() => assertRecognizedNodeEnv()).toThrow(/<unset>/);
  });

  it('names the offending value and the recognized set so the operator can fix it without reading source', () => {
    expect(() => assertRecognizedNodeEnv('prod')).toThrow(/prod/);
    expect(() => assertRecognizedNodeEnv('prod')).toThrow(/development.*test.*staging.*production/s);
  });

  it('does not leak a huge attacker-controlled value into the boot log verbatim', () => {
    // NODE_ENV is operator-supplied, not attacker-supplied, but the message is
    // logged — keep it bounded rather than echoing an unbounded string.
    const huge = 'x'.repeat(5000);
    let message = '';
    try {
      assertRecognizedNodeEnv(huge);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/FATAL/);
    expect(message.length).toBeLessThan(500);
  });

  /**
   * The reason this assertion exists. `isProductionLike()` USED TO return FALSE
   * for an unset or unrecognized NODE_ENV, so every control gated on it silently
   * no-op'd: MCP_OAUTH_SIGNING_SECRET kept the committed literal
   * 'dev-mcp-oauth-secret' (forgeable HS256 MCP tokens), JWT_ACCESS_SECRET fell
   * back to 'dev-access-secret', Swagger mounted unauthenticated, CORS defaulted
   * to localhost instead of FATAL, and the TRUST_PROXY fail-closed check was
   * skipped. `isDeployedEnv()` meanwhile treated the SAME value as deployed — a
   * divergence this describe block originally pinned as the motivation for
   * `assertRecognizedNodeEnv()`.
   *
   * PIN-REFRESH UPDATE (shared-dto R5, be8d14f, published as @kineticflux/shared-dto
   * 0.0.263): `isProductionLike()` itself was inverted to the same fail-closed
   * ALLOWLIST shape as `isDeployedEnv()` — see its doc comment in
   * `node_modules/@kineticflux/shared-dto/dist/env/isProductionLike.js`. The two
   * helpers now AGREE (both TRUE) for unset/unrecognized NODE_ENV, so the
   * divergence itself no longer exists. `assertRecognizedNodeEnv()` remains the
   * belt-and-braces boot-refusal regardless — it never called `isProductionLike()`
   * (grep confirms) and refuses to boot on these values purely off its own
   * `RECOGNIZED_NODE_ENVS` allowlist. These tests now pin the CONVERGENCE (and
   * that the boot-refusal holds independent of it) rather than the closed
   * divergence.
   */
  describe('the fail-open window it closes', () => {
    it.each([undefined, 'prod', ''])('isProductionLike now agrees with isDeployedEnv (both TRUE) for %s — post shared-dto-R5 convergence', (value) => {
      if (value === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = value;

      expect(isProductionLike()).toBe(true); // → every production-gated control ON (fail-closed, shared-dto R5)
      expect(isDeployedEnv()).toBe(true); // → SSRF strictness also on — the two now agree
      expect(() => assertRecognizedNodeEnv()).toThrow(/FATAL/); // → svc still refuses to boot regardless
    });

    it.each(['production', 'staging'])('the two AGREE for %s, and boot is allowed', (value) => {
      process.env.NODE_ENV = value;

      expect(isProductionLike()).toBe(true);
      expect(isDeployedEnv()).toBe(true);
      expect(() => assertRecognizedNodeEnv()).not.toThrow();
    });

    it.each(['development', 'test'])('local dev/test stays completely unaffected (%s boots, relaxations stay on)', (value) => {
      process.env.NODE_ENV = value;

      expect(isProductionLike()).toBe(false);
      expect(isDeployedEnv()).toBe(false);
      expect(() => assertRecognizedNodeEnv()).not.toThrow();
    });
  });

  it('reads process.env.NODE_ENV by default', () => {
    process.env.NODE_ENV = 'staging';
    expect(() => assertRecognizedNodeEnv()).not.toThrow();
    process.env.NODE_ENV = 'nonsense';
    expect(() => assertRecognizedNodeEnv()).toThrow(/FATAL/);
  });
});
