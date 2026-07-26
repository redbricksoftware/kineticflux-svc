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
 * from NODE_ENV through two functions that DISAGREE on an unrecognized value:
 *
 *   - `isDeployedEnv()` (SVC-SEC-009) is a fail-SAFE allowlist: only an explicit
 *     `development`/`test` relaxes; unset or unrecognized ⇒ deployed ⇒ strict.
 *   - `isProductionLike()` (shared-dto) is the OPPOSITE direction and returns
 *     FALSE for unset or unrecognized — so every control gated on it silently
 *     no-ops.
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
 * This is the SVC-LOCAL closure of that window. `isProductionLike()` itself lives
 * in shared-dto and is consumed by runner, token-svc, eval-svc, sse-gateway and
 * web, so inverting ITS unset-semantics is a cross-repo contract change and is
 * deliberately NOT done here. Because svc cannot boot with an unrecognized value,
 * every one of svc's ~30 `isProductionLike()` call sites is guaranteed to run
 * under a recognized env regardless.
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
      `NODE_ENV selects this service's security posture — an unrecognized value silently disables the production/staging startup assertions (OAuth signing-secret strength, JWT secret, CORS allowlist, TRUST_PROXY, Swagger auth) instead of enforcing them. Refusing to boot.`,
  );
}
