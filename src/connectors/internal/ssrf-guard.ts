/**
 * Prod-only hostname blocklist for server-to-server fetches against
 * user-supplied URLs.
 *
 * Extracted from `assist-config.service.ts::listOllamaModels` so the same gate
 * applies to every code path that probes an admin- or user-controlled URL
 * (Ollama test-credential adapter, future probes for other self-hosted
 * vendors, etc.). Centralising this list also means a single place to update
 * coverage if a new private-IP class surfaces.
 *
 * Behaviour:
 * - Returns `false` in non-production. Local dev / CI workflows commonly hit
 *   loopback (Ollama at `localhost:11434`, Postgres at `127.0.0.1`, etc.) and
 *   the developer owns the host, so the gate is unnecessary friction. Same
 *   dev-only relaxation pattern as `installMissingOrgFilterGuard`.
 * - In production, returns `true` for any hostname matching loopback,
 *   RFC-1918 private IPv4 ranges, IPv4 link-local (169.254.0.0/16 — AWS / EC2
 *   metadata), IPv4 0.0.0.0/8, IPv6 loopback / link-local / ULA, hostnames
 *   ending in `.internal` or `.local`, or the literal `localhost`.
 *
 * Known limitation (deliberate, tracked elsewhere): the check is purely
 * string-based on the hostname. A public DNS name that resolves to a private
 * IP — or the local `/etc/hosts` — bypasses it. Closing that hole requires
 * resolving the hostname and re-checking the resolved IP before fetch
 * (DNS-rebinding-class follow-up; see CLAUDE.md note on listOllamaModels).
 */
export function isBlockedSsrfHostname(hostname: string): boolean {
  if (process.env.NODE_ENV !== 'production') return false;
  return SSRF_BLOCKED_PATTERNS.some((p) => p.test(hostname));
}

/**
 * Exposed for unit testing only — production callers should go through
 * `isBlockedSsrfHostname` (which honours the NODE_ENV gate).
 */
export const SSRF_BLOCKED_PATTERNS: ReadonlyArray<RegExp> = [
  /^localhost$/i, // hostname loopback
  /^127\./, // IPv4 loopback (127.0.0.0/8)
  /^169\.254\./, // IPv4 link-local (AWS / GCP / Azure metadata)
  /^10\./, // RFC-1918
  /^172\.(1[6-9]|2\d|3[01])\./, // RFC-1918
  /^192\.168\./, // RFC-1918
  /^0\./, // 0.0.0.0/8 (includes the literal 0.0.0.0)
  /^\[?::1\]?$/, // IPv6 loopback (with or without brackets)
  /^\[?fe[89ab][0-9a-f]:/i, // IPv6 link-local fe80::/10
  /^\[?f[cd][0-9a-f]{2}:/i, // IPv6 ULA fc00::/7
  /\.internal$/i, // AWS-style internal DNS suffix
  /\.local$/i, // mDNS / Bonjour suffix
];
