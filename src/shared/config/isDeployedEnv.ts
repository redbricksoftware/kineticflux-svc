/**
 * A "deployed" environment is production or staging — the only envs where svc runs
 * in the cloud, so a loopback / RFC-1918 target would mean svc's own network and
 * SSRF blocklists are a real defense. In dev/test svc runs on the developer's
 * machine, where a loopback/LAN target (e.g. a local Ollama at 127.0.0.1:11434) is a
 * legitimate local integration rather than an attack.
 *
 * Consumers use this as the single gate for dev-only SSRF carve-outs (fetchPinned's
 * `allowPrivateTargets`, the Assist Ollama baseUrl guard). Kept in its own module so
 * it is never shadowed by a spec that mocks the whole `fetchPinned` module.
 *
 * SVC-SEC-009: this used to be a fail-open DENYLIST — `NODE_ENV === 'production' ||
 * NODE_ENV === 'staging'`, true only for an exact-match string with no
 * normalization. Every other value (absent, `'Production'`, `'prod'`, a
 * trailing-space `'staging '`) fell through to the branch that *enables* the
 * relaxation, so a single env-var typo silently downgraded cloud SSRF posture to
 * dev-relaxed with no boot failure. Inverted to a fail-safe ALLOWLIST: relaxation
 * is permitted ONLY for an explicit, normalized (trim + lowercase) `development`
 * or `test`; every other value — including unset or unrecognized — is treated as
 * deployed (strict). This can only make MORE values resolve to "deployed", never
 * fewer, so it is fail-SAFER than before (mirrors the same normalization rationale
 * as shared-dto's `isProductionLike`, DTO-SEC-006).
 *
 * Deliberately DIVERGES from `isProductionLike` on an unset NODE_ENV:
 * `isProductionLike(undefined)` is `false` (not production-like), while
 * `isDeployedEnv()` with NODE_ENV unset is `true` (deployed). This is
 * intentional, not drift to reconcile: `isDeployedEnv()` gates a RELAXATION
 * (the dev-only SSRF carve-out) that must apply ONLY on an explicit opt-in, so
 * its safe default on an unrecognized env is "deployed" (relaxation OFF).
 * `isProductionLike` gates the opposite direction (controls that must be
 * ACTIVE in production/staging) and is unrelated to this SVC-SEC-009 fix — do
 * not change `isDeployedEnv()` to match its unset-default.
 *
 * SVC-SEC-133 UPDATE: that divergence was itself the bug — an unset/unrecognized
 * NODE_ENV made this function strict while making `isProductionLike` permissive,
 * so the auth/OAuth/CORS/trust-proxy/Swagger controls silently switched off. It
 * is now unreachable in a booted svc: `assertRecognizedNodeEnv()` (main.ts, first
 * assertion) refuses to boot on anything outside development/test/staging/
 * production, so this function only ever sees a recognized value at runtime. The
 * unset-default above is kept anyway — belt-and-braces, and this module is also
 * imported directly by tests.
 */
const DEV_RELAXED_NODE_ENVS = new Set(['development', 'test']);

export function isDeployedEnv(): boolean {
  const normalized = process.env.NODE_ENV?.trim().toLowerCase() ?? '';
  return !DEV_RELAXED_NODE_ENVS.has(normalized);
}
