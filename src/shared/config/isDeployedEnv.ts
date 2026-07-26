import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';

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
 * Now IDENTICAL to shared-dto's `isProductionLike()` (R5, shared-dto 0.0.261):
 * both compute `!{development,test}.has(normalized)`, so unset and unrecognized
 * values resolve to strict in both. The earlier comment describing the unset-case
 * divergence as "intentional, not drift" is obsolete — R5 reconciled it in the
 * direction this function already had right. The SVC-SEC-133 UPDATE note below
 * stands: the divergence WAS the bug.
 *
 * Rationale for delegating rather than keeping a second copy: two hand-maintained
 * copies of one security predicate produced two live divergences (DTO-SEC-033's
 * normalization gap; the unset case). One predicate, two intent-named surfaces —
 * the wrapper is kept because the NAME is what ~30 call sites read: `isDeployedEnv()`
 * gates relaxations that may only be ON locally, `isProductionLike()` gates controls
 * that must be ON in the cloud. Same boolean, opposite reading direction.
 *
 * SVC-SEC-133 UPDATE: that divergence was itself the bug — an unset/unrecognized
 * NODE_ENV made this function strict while making `isProductionLike` permissive,
 * so the auth/OAuth/CORS/trust-proxy/Swagger controls silently switched off. It
 * is now unreachable in a booted svc: `assertRecognizedNodeEnv()` (main.ts, first
 * assertion) refuses to boot on anything outside development/test/staging/
 * production, so this function only ever sees a recognized value at runtime. The
 * fail-safe unset-default is kept anyway — belt-and-braces, and this module is
 * also imported directly by tests.
 */
export function isDeployedEnv(): boolean {
  return isProductionLike();
}
