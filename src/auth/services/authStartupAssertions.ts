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
 * Refuse to boot in production if JWT signing secrets are missing, default,
 * or too short, or if WEB_ORIGIN is missing/wildcard/malformed. Mirrors
 * assertVaultProductionConfig.
 *
 * WEB_ORIGIN is the targetOrigin used by OAuth callback pages that
 * postMessage back to the opener. Falling back to "*" lets any window in the
 * browser eavesdrop on the OAuth result (svc finding 2026-05-21).
 */
export function assertAuthProductionConfig(): void {
  if (process.env.NODE_ENV !== 'production') return;
  assertSecret('JWT_ACCESS_SECRET', process.env.JWT_ACCESS_SECRET);
  assertSecret('JWT_REFRESH_SECRET', process.env.JWT_REFRESH_SECRET);
  assertWebOrigin(process.env.WEB_ORIGIN);
}
