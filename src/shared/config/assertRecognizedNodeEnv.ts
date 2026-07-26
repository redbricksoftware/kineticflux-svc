/**
 * The only NODE_ENV values svc understands. Every environment-gated security
 * control in this service resolves its posture from one of these four; anything
 * else is a misconfiguration, not a fifth environment.
 */
export const RECOGNIZED_NODE_ENVS = ['development', 'test', 'staging', 'production'] as const;

/** Longest NODE_ENV echoed back verbatim in the FATAL message. */
const MAX_ECHOED_VALUE_LENGTH = 64;

/**
 * Refuse to boot unless NODE_ENV is one of the four recognized values
 * (SVC-SEC-133).
 *
 * WHY THIS IS FATAL RATHER THAN A WARNING — svc derives its security posture
 * from NODE_ENV, and the two predicates it reads that posture through USED TO
 * DISAGREE on an unrecognized value:
 *
 *   - `isDeployedEnv()` (SVC-SEC-009) is a fail-SAFE allowlist: only an explicit
 *     `development`/`test` relaxes; unset or unrecognized ⇒ deployed ⇒ strict.
 *   - `isProductionLike()` (shared-dto) USED TO be the OPPOSITE direction,
 *     returning FALSE for unset or unrecognized — so every control gated on it
 *     silently no-op'd.
 *
 * A deploy manifest that omits NODE_ENV, or sets the very common `prod`, used to
 * boot happily into that second branch and take the whole production-gated set
 * offline at once:
 *
 *   - `assertOauthProductionConfig()` becomes a no-op, so
 *     `getMcpOauthSigningSecret()` returns the COMMITTED literal
 *     'dev-mcp-oauth-secret' and `assertMcpOauthSigningSecret()` — the entire
 *     SVC-SEC-124 fix — early-returns. MCP OAuth access tokens are HS256-signed
 *     with that public constant, i.e. forgeable offline for ANY organizationId /
 *     mcpServerId.
 *   - `JWT_ACCESS_SECRET` falls back to 'dev-access-secret'.
 *   - Swagger mounts unauthenticated.
 *   - CORS quietly defaults to `http://localhost:5173` instead of the intended
 *     FATAL on an unset `CORS_ALLOWED_ORIGINS`.
 *   - The fail-closed TRUST_PROXY check is skipped, so the global rate limiter
 *     keys every request on the load balancer's IP.
 *
 * None of that is individually detectable at boot — the service comes up
 * "healthy". A single typo is therefore worth a hard stop: an operator who sees
 * this error fixes one env var, whereas the silent branch ships forgeable tokens.
 *
 * This assertion was the SVC-LOCAL closure of that window, landed while
 * `isProductionLike()`'s unset-semantics were still fail-open. That cross-repo
 * inversion HAS SINCE BEEN DONE (shared-dto be8d14f / 0.0.261, R5): the helper
 * is now the same fail-closed allowlist as `isDeployedEnv()`, and the two agree
 * on every input. The blast radius that made the inversion look expensive was
 * overstated in this comment's first version — it named runner, token-svc,
 * eval-svc, sse-gateway and web as consumers, but a fleet-wide grep finds only
 * TWO: svc and sse-gateway. The other four never imported it.
 *
 * The guard stays regardless, and its purpose is now the narrower, still-real
 * one: a typo'd deploy manifest becomes a one-line operator error at boot
 * instead of a silently over-strict posture nobody chose. Post-R5 an
 * unrecognized NODE_ENV no longer disables controls — it turns them all ON,
 * including in what the operator believed was a dev box. Failing loudly on the
 * typo is still better than either silent direction. And because svc cannot boot
 * with an unrecognized value, every `isProductionLike()` / `isDeployedEnv()` call
 * site in svc is guaranteed to run under a recognized env regardless.
 *
 * MAINTENANCE RULE — two lists sit on this axis, and a new environment value
 * (say `staging2`) has to be added to BOTH:
 *
 *   - shared-dto's `NON_PRODUCTION_NODE_ENVS` (inside `isProductionLike`), the
 *     single security predicate now that `isDeployedEnv()` delegates to it.
 *   - `RECOGNIZED_NODE_ENVS` here, which boot-refuses everything else.
 *
 * Missing either list is safe, just differently visible. Added to shared-dto's
 * set but not here, svc refuses to boot — loud and inert. Added here but not
 * there, the value simply takes the strict posture — silent but correct.
 * Neither half-edit can relax a control.
 *
 * Edit shared-dto's set the more carefully of the two, because this file's
 * assertion protects svc ONLY. Consumers with no equivalent boot gate — today
 * sse-gateway (`bootValidation.ts`), tomorrow any new one — take the shared
 * set's effect immediately, with no refusal to signal it. The full blast-radius
 * note lives on the shared-dto side.
 *
 * Local dev is unaffected: `.env` ships `NODE_ENV=development` on line 1, and
 * @nestjs/config's `ConfigModule.forRoot()` — evaluated when `app.module.js` is
 * imported, i.e. BEFORE main.ts's top-level statements run — assigns it into
 * `process.env` before this assertion is reached.
 *
 * Normalization (trim + lowercase) deliberately matches `isProductionLike` and
 * `isDeployedEnv` exactly, so `Production` and `' staging '` are accepted here
 * for the same reason those two already honor them. A value this function
 * accepts is a value both of those classify correctly.
 */
export function assertRecognizedNodeEnv(nodeEnv: string | undefined = process.env.NODE_ENV): void {
  const normalized = nodeEnv?.trim().toLowerCase() ?? '';
  if ((RECOGNIZED_NODE_ENVS as readonly string[]).includes(normalized)) return;

  const echoed = nodeEnv === undefined ? '<unset>' : JSON.stringify(nodeEnv.slice(0, MAX_ECHOED_VALUE_LENGTH));
  throw new Error(
    `FATAL: NODE_ENV is ${echoed}, which svc does not recognize. It must be exactly one of: ${RECOGNIZED_NODE_ENVS.join(', ')} (case and surrounding whitespace are ignored). ` +
      `NODE_ENV selects this service's security posture: an unrecognized value is treated as production-like, forcing every production/staging control ON (OAuth secret strength, JWT secret, CORS allowlist, TRUST_PROXY, Swagger auth). Refusing to boot.`,
  );
}
