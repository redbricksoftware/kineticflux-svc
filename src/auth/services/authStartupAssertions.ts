import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';
import { isOnThisMachineOnly } from '../../shared/config/publicUrl.js';

const KNOWN_BAD_LITERALS: ReadonlySet<string> = new Set([
  'changeme',
  'dev-access-secret',
  'dev-refresh-secret',
  'local-dev-access-secret',
  'local-dev-refresh-secret',
  // MCP OAuth 2.1 signing-secret dev default (oauth.config.ts DEV_MCP_OAUTH_SIGNING_SECRET).
  // Registered here so `assertSecret` rejects it for MCP_OAUTH_SIGNING_SECRET regardless of
  // length (SVC-SEC-124) — the shared bad-literal registry, same pattern as the JWT dev defaults.
  'dev-mcp-oauth-secret',
]);

const MIN_SECRET_LENGTH = 32;

/**
 * Validate a single JWT signing secret in production-like environments. Exported
 * so the DI factory in `auth.module.ts` can validate the EXACT resolved value it
 * is about to inject (svc-auth-rbac-8) — guaranteeing the validated value and
 * the injected value are provably identical, rather than validating
 * `process.env` separately (a different source of truth).
 */
export function assertJwtSecret(name: string, value: string | undefined): void {
  if (!isProductionLike()) return;
  assertSecret(name, value);
}

export function assertSecret(name: string, value: string | undefined): void {
  if (!value) {
    throw new Error(`FATAL: ${name} must be set in production.`);
  }
  if (KNOWN_BAD_LITERALS.has(value)) {
    throw new Error(`FATAL: ${name} is an insecure default value. Set it to a strong random secret in production.`);
  }
  if (value.length < MIN_SECRET_LENGTH) {
    throw new Error(`FATAL: ${name} must be at least ${MIN_SECRET_LENGTH} chars in production (got ${value.length}).`);
  }
}

function assertWebOrigin(value: string | undefined): void {
  if (!value) {
    throw new Error('FATAL: WEB_ORIGIN must be set in production (e.g. https://app.kineticflux.io). It is the targetOrigin used when OAuth callbacks postMessage back to the opener — missing it falls back to "*" and leaks payloads to any window.');
  }
  if (value === '*') {
    throw new Error('FATAL: WEB_ORIGIN must not be "*" in production. Set it to the exact https:// origin of the web app.');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`FATAL: WEB_ORIGIN must be a valid URL (got "${value}"). Expected e.g. https://app.kineticflux.io.`);
  }
  // http://localhost is no address that anybody else could be sent to.
  if (parsed.protocol !== 'https:' && !isOnThisMachineOnly()) {
    throw new Error(`FATAL: WEB_ORIGIN must use https:// in production (got "${value}").`);
  }
  // postMessage's targetOrigin is an origin literal — `${protocol}//${host}`
  // with no path, query, fragment, or trailing slash. Any extra component
  // would make the browser silently drop the message.
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error(`FATAL: WEB_ORIGIN must be an origin only — no path component (got "${value}").`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`FATAL: WEB_ORIGIN must be an origin only — no query string or fragment (got "${value}").`);
  }
  if (value.endsWith('/')) {
    throw new Error(`FATAL: WEB_ORIGIN must not have a trailing slash (got "${value}").`);
  }
}

/**
 * Refuse to boot in production-like environments (production OR staging) if
 * JWT signing secrets are missing, default, or too short, if WEB_ORIGIN is
 * missing/wildcard/malformed, or if SVC_INTERNAL_TOKEN is missing/too short.
 * Mirrors assertVaultProductionConfig.
 *
 * WEB_ORIGIN is the targetOrigin used by OAuth callback pages that
 * postMessage back to the opener. Falling back to "*" lets any window in the
 * browser eavesdrop on the OAuth result (svc finding 2026-05-21).
 *
 * SVC_INTERNAL_TOKEN authenticates internal /internal/* calls from runner
 * workers/agents (artifact upload, secret resolution, terminal-status
 * writeback) via InternalRunnerGuard. If it is unset/blank, the guard rejects
 * every internal call and ALL flow runs fail silently at the runner→svc
 * boundary while the pod looks healthy. Fail-fast at boot instead — same
 * fatal posture as the JWT secrets and CORS_ALLOWED_ORIGINS
 * (svc-auth-rbac.md HIGH / svc-auth-tenancy-findings.md LOW-3).
 *
 * Gated on isProductionLike() (production OR staging) rather than a raw
 * NODE_ENV==='production' check so staging deployments exercise the same
 * fail-fast secret hygiene before real traffic reaches production.
 */
export function assertAuthProductionConfig(jwtAccessSecret: string | undefined = process.env.JWT_ACCESS_SECRET, jwtRefreshSecret: string | undefined = process.env.JWT_REFRESH_SECRET): void {
  if (!isProductionLike()) return;
  // The two JWT secrets are validated against the values passed in. main.ts
  // calls this before DI exists and so passes the env values; the auth.module
  // DI factory ALSO validates the resolved ConfigService value at the single
  // injection point via assertJwtSecret, so the value actually injected can
  // never diverge from a validated one (svc-auth-rbac-8).
  assertSecret('JWT_ACCESS_SECRET', jwtAccessSecret);
  assertSecret('JWT_REFRESH_SECRET', jwtRefreshSecret);
  // WEB_ORIGIN and SVC_INTERNAL_TOKEN remain env-only — they are not resolved
  // through the auth DI factories.
  assertWebOrigin(process.env.WEB_ORIGIN);
  assertSecret('SVC_INTERNAL_TOKEN', process.env.SVC_INTERNAL_TOKEN);
  // The previous ones are only set while a token is being changed; they open the same doors.
  // Without SSE_GATEWAY_INTERNAL_TOKEN svc falls back to SVC_INTERNAL_TOKEN with a warning (High #5).
  for (const name of ['SVC_INTERNAL_TOKEN_PREVIOUS', 'SSE_GATEWAY_INTERNAL_TOKEN', 'SSE_GATEWAY_INTERNAL_TOKEN_PREVIOUS']) {
    if (process.env[name]) assertSecret(name, process.env[name]);
  }
}
