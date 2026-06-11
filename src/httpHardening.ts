/**
 * HTTP-layer hardening helpers used by the composition root (`main.ts`).
 *
 * These live in their own module (rather than inline in `main.ts`) so they can
 * be unit-tested in isolation. Importing `main.ts` directly executes
 * `bootstrap()` at module load, which would attempt to stand up the whole Nest
 * app — so any pure logic worth testing is hoisted here.
 */

/**
 * Resolve the Express `trust proxy` setting from TRUST_PROXY (L2 hardening).
 * Express accepts boolean | hop-count | a comma-list of IPs/subnets or the
 * preset names loopback/linklocal/uniquelocal. The previous code passed any
 * non-numeric string straight through, so a typo or hostile value silently
 * became a "trusted subnet" pattern. Validate against the allowlist and throw
 * on anything else so misconfiguration fails fast at boot.
 */
export function resolveTrustProxy(raw: string | undefined): boolean | number | string {
  if (raw === undefined) return 1;
  if (raw === 'true') return true;
  if (raw === 'false') return false;

  const asNum = Number(raw);
  if (!Number.isNaN(asNum)) {
    if (!Number.isInteger(asNum) || asNum < 0) {
      throw new Error(`FATAL: TRUST_PROXY numeric value must be a non-negative integer hop count, got "${raw}".`);
    }
    return asNum;
  }

  // Non-numeric: must be a comma-list of presets / IPv4 / IPv6 / CIDR.
  const PRESETS = new Set(['loopback', 'linklocal', 'uniquelocal']);
  const ipv4Cidr = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/;
  const ipv6Cidr = /^[0-9a-fA-F:]+(\/\d{1,3})?$/;
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new Error(`FATAL: TRUST_PROXY is set but empty.`);
  }
  for (const p of parts) {
    if (!PRESETS.has(p) && !ipv4Cidr.test(p) && !ipv6Cidr.test(p)) {
      throw new Error(`FATAL: TRUST_PROXY entry "${p}" is not a hop count, boolean, preset (loopback/linklocal/uniquelocal), IP, or CIDR.`);
    }
  }
  return raw;
}

/**
 * Routes whose auth IS the HMAC signature over the raw request body. They need
 * both the original bytes preserved (for signature recomputation) and the
 * wider 2mb body cap; every other route is capped at the documented 1mb
 * per-trigger default. Mounted ahead of the global JSON parser in `main.ts`
 * (Express runs path-scoped middleware first, so the larger limit wins here).
 *
 * IMPORTANT (svc-auth-rbac-15): any NEW HMAC-authenticated webhook route whose
 * path prefix is NOT listed here falls under the global 1mb body-parser cap —
 * rawBody is still captured (the global parser also installs captureRawBody, so
 * HMAC verification keeps working), but valid vendor payloads >1mb are rejected
 * with 413. Add the prefix here when you add a new webhook ingress endpoint.
 * Future: derive this list from the trigger connector registry automatically.
 */
export const WEBHOOK_INGRESS_PREFIXES = ['/webhooks', '/triggers/github/events', '/triggers/zendesk/events', '/triggers/slack/events'] as const;

/** Global (non-webhook) JSON body cap — matches the documented per-trigger default. */
export const GLOBAL_JSON_BODY_LIMIT = '1mb';

/** Webhook-ingress JSON body cap — the documented hard ceiling for vendor payloads. */
export const WEBHOOK_JSON_BODY_LIMIT = '2mb';

/**
 * CORS custom request headers allowed on cross-origin requests.
 *
 * SECURITY (XC-jwt-cors-cookies-F1): on a cross-origin (sibling-subdomain)
 * deployment the browser BLOCKS any preflight whose request headers are not
 * listed here. This breaks authenticated writes silently in cross-origin
 * topologies (unit/e2e tests run same-origin and miss it).
 *
 * Keep this list in sync with every custom header the web client and gateway
 * send to svc:
 *   - X-Impersonation-Elevate / X-Impersonation-Reason — sent by web/src/api/client.ts
 *     on every non-GET mutating request during platform-admin impersonation;
 *     required by PlatformImpersonationReadOnlyGuard.
 *   - X-Request-Id — propagated by the web client and sse-gateway for tracing.
 *
 * Standard headers (Authorization, Content-Type) are intentionally listed
 * explicitly rather than via a wildcard to maintain a closed allowlist.
 */
export const CORS_ALLOWED_HEADERS = ['Authorization', 'Content-Type', 'X-Impersonation-Elevate', 'X-Impersonation-Reason', 'X-Request-Id'] as const;
