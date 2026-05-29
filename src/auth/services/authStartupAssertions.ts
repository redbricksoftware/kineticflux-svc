import { isProductionLike } from '@kineticflux/shared-dto/env/isProductionLike';

const KNOWN_BAD_LITERALS: ReadonlySet<string> = new Set(['changeme', 'dev-access-secret', 'dev-refresh-secret', 'local-dev-access-secret', 'local-dev-refresh-secret']);

const MIN_SECRET_LENGTH = 32;

function assertSecret(name: string, value: string | undefined): void {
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
  if (parsed.protocol !== 'https:') {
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
export function assertAuthProductionConfig(): void {
  if (!isProductionLike()) return;
  assertSecret('JWT_ACCESS_SECRET', process.env.JWT_ACCESS_SECRET);
  assertSecret('JWT_REFRESH_SECRET', process.env.JWT_REFRESH_SECRET);
  assertWebOrigin(process.env.WEB_ORIGIN);
  assertSecret('SVC_INTERNAL_TOKEN', process.env.SVC_INTERNAL_TOKEN);
}
