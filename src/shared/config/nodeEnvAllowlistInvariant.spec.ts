/**
 * Tripwire for the two-list maintenance rule documented in
 * `assertRecognizedNodeEnv.ts` (svc 76856267).
 *
 * Two allowlists sit on the NODE_ENV axis and a new environment value has to be
 * added to BOTH:
 *
 *   - shared-dto's `NON_PRODUCTION_NODE_ENVS` — the single security predicate,
 *     now that `isDeployedEnv()` delegates to `isProductionLike()` (R5).
 *   - svc's `RECOGNIZED_NODE_ENVS` — the boot gate that refuses everything else.
 *
 * The rule was prose-only until shared-dto 0.0.267 exported the set, because a
 * spec here could not enumerate a module-private const. It is now enforceable,
 * so it is enforced: the risky direction is a value shared-dto RELAXES that
 * svc's boot gate does not RECOGNIZE — svc would refuse to boot in an
 * environment somebody deliberately configured as non-production. Fail-safe,
 * but a split-brain nobody chose, and previously only discoverable by deploying.
 *
 * Imported from the `env/isProductionLike` SUBPATH, never the root barrel — the
 * barrel transitively pulls NestJS/TypeORM, and neither the constant nor the
 * function is re-exported there.
 */
import { NON_PRODUCTION_NODE_ENVS, isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';
import { RECOGNIZED_NODE_ENVS } from './assertRecognizedNodeEnv.js';
import { isDeployedEnv } from './isDeployedEnv.js';

describe('NODE_ENV two-list invariant (svc RECOGNIZED_NODE_ENVS ⊇ shared-dto NON_PRODUCTION_NODE_ENVS)', () => {
  const ORIGINAL = process.env.NODE_ENV;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = ORIGINAL;
  });

  /**
   * Iterating the EXPORTED array is the whole point. Asserting against a
   * hardcoded `['development', 'test']` would pass forever against a stale
   * literal and miss the exact split-brain this file exists to catch.
   */
  it('every environment shared-dto relaxes is one svc will boot into', () => {
    expect(NON_PRODUCTION_NODE_ENVS.length).toBeGreaterThan(0); // guard: an empty array would pass the loop vacuously
    for (const nodeEnv of NON_PRODUCTION_NODE_ENVS) {
      expect(RECOGNIZED_NODE_ENVS as readonly string[]).toContain(nodeEnv);
    }
  });

  /**
   * The invariant above is only meaningful if the exported array actually
   * describes the predicate's behavior. shared-dto derives its lookup Set from
   * this array today (`new Set(NON_PRODUCTION_NODE_ENVS)`), so they cannot
   * drift — but if a future edit re-forked them, the test above would keep
   * passing against an array that no longer said anything true. Pin the array
   * to the behavior so it stays trustworthy as the thing we check against.
   */
  it('the exported array describes what isProductionLike actually does', () => {
    for (const nodeEnv of NON_PRODUCTION_NODE_ENVS) {
      process.env.NODE_ENV = nodeEnv;
      expect(isProductionLike()).toBe(false);
      expect(isDeployedEnv()).toBe(false);
    }
    // The converse: a recognized value NOT in the relaxed list must be strict.
    for (const nodeEnv of RECOGNIZED_NODE_ENVS.filter((e) => !NON_PRODUCTION_NODE_ENVS.includes(e))) {
      process.env.NODE_ENV = nodeEnv;
      expect(isProductionLike()).toBe(true);
      expect(isDeployedEnv()).toBe(true);
    }
  });

  /**
   * svc depends on this export being immutable, so it asserts it rather than
   * trusting the pin. shared-dto 0.0.266 briefly exported the live lookup Set;
   * `Object.freeze` does not protect a Set's contents, so any code in the
   * process could have added a member and silently relaxed the fail-closed
   * predicate for every consumer. 0.0.267 replaced it with a frozen ARRAY
   * (dbdbf02), which svc pins directly — 0.0.266 was skipped entirely.
   */
  it('the exported allowlist cannot be mutated at runtime', () => {
    expect(Array.isArray(NON_PRODUCTION_NODE_ENVS)).toBe(true);
    expect(Object.isFrozen(NON_PRODUCTION_NODE_ENVS)).toBe(true);
    expect(() => (NON_PRODUCTION_NODE_ENVS as string[]).push('staging')).toThrow();
    expect(NON_PRODUCTION_NODE_ENVS).not.toContain('staging');
  });
});

/**
 * The delegation itself: `isDeployedEnv()` is a named wrapper over
 * `isProductionLike()`, kept because the name reads correctly at ~30 SSRF
 * carve-out call sites. Same boolean, opposite reading direction — so any
 * future edit that re-forks the two predicates must fail here.
 */
describe('isDeployedEnv delegates to isProductionLike (R5 dedup)', () => {
  const ORIGINAL = process.env.NODE_ENV;
  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = ORIGINAL;
  });

  it.each([...RECOGNIZED_NODE_ENVS])('agrees for %s', (nodeEnv) => {
    process.env.NODE_ENV = nodeEnv;
    expect(isDeployedEnv()).toBe(isProductionLike());
  });

  /**
   * Unset goes through `delete`, NEVER `isProductionLike(undefined)` — an
   * explicit `undefined` argument is indistinguishable from omission in JS, so
   * it triggers the default parameter and re-reads `process.env.NODE_ENV`
   * (which jest sets to 'test'), silently asserting the opposite case.
   */
  it('agrees when NODE_ENV is unset, and both fail closed — the case R5 reconciled', () => {
    delete process.env.NODE_ENV;
    expect(isDeployedEnv()).toBe(isProductionLike());
    expect(isDeployedEnv()).toBe(true);
  });

  it('agrees on an unrecognized value, and both fail closed', () => {
    process.env.NODE_ENV = 'produciton';
    expect(isDeployedEnv()).toBe(isProductionLike());
    expect(isDeployedEnv()).toBe(true);
  });
});
