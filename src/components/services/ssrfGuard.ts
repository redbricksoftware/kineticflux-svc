/**
 * SSRF guard for the `loadOptions` outbound HTTP path.
 *
 * This is the ONLY outbound-fetch surface for `loadOptions` in svc. Task 5 routes
 * every `LoadOptionsContext.fetch` call through `ssrfFetch`. No other export in
 * this module performs outbound HTTP.
 *
 * ## Design (mirrors spec §4.4)
 *
 * Rule 1 – URL parse: rejects invalid URLs.
 * Rule 2 – Scheme: only `http:` and `https:` are accepted. `file://`, `gopher://`,
 *           `ftp://`, etc. are rejected immediately.
 * Rule 3 – Allowlist: the hostname must appear in `allowedHosts` (exact or `*.` wildcard).
 * Rule 4 – Always-blocked hostnames: `metadata.google.internal` and similar cloud-metadata
 *           hostnames are hard-coded into `ALWAYS_BLOCKED_HOSTNAMES`. These are blocked
 *           BEFORE the allowlist check so they can never be added to an allowlist.
 * Rule 5 – Private / reserved IP denylist: after DNS resolution, the resolved IP is
 *           checked against RFC 1918 private ranges, link-local (169.254/16), loopback
 *           (127/8, ::1), RFC 6598 shared address space (100.64/10, common AWS NAT
 *           hairpin), and ULA IPv6 (fc00::/7). This supersedes the allowlist for every
 *           range EXCEPT loopback — `127.0.0.1`/`localhost` are allowed when they are
 *           explicitly listed in `allowedHosts` (necessary for Ollama-on-localhost).
 * Rule 6 – IPv6 loopback (::1) is never allowed, even if listed. Ollama requires v4
 *           (`127.0.0.1`). We resolve only v4 via `lookup({family: 4})`, but a literal
 *           `[::1]` in the URL bypasses DNS, so we check it explicitly.
 * Rule 7 – Redirects are NOT followed (`redirect: 'error'`). A redirect from an
 *           allowlisted host to an internal destination would bypass every rule above.
 *           Callers receive 3xx responses as-is; they may choose to retry the new URL
 *           through `ssrfFetch` again, at which point all rules re-apply.
 * Rule 8 – 5-second timeout (configurable for tests) + 1 MB response body cap.
 *
 * ## Why rule 5 supersedes rule 4 for non-loopback ranges
 *
 * DNS rebinding: an attacker can register `attacker.example.com` in the allowlist,
 * then serve a short-TTL DNS record pointing at `169.254.169.254`. The lookup at
 * request time sees the private IP and blocks it, even though the allowlist passed.
 */

import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

// ---------------------------------------------------------------------------
// Error types
// ---------------------------------------------------------------------------

export class AllowedHostsViolationError extends Error {
  constructor(public readonly hostname: string) {
    super(`Hostname '${hostname}' is not in the allowed hosts list.`);
    this.name = 'AllowedHostsViolationError';
  }
}

export class BlockedIpError extends Error {
  constructor(public readonly ip: string) {
    super(`Resolved IP '${ip}' is in the always-blocked range.`);
    this.name = 'BlockedIpError';
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface SsrfFetchOptions {
  allowedHosts: string[];
  /** Override the underlying fetch impl. Used in tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * Override the DNS resolver. Defaults to `node:dns/promises lookup`.
   * Inject in tests to avoid real DNS lookups for non-routable test hostnames.
   */
  resolveFn?: (hostname: string) => Promise<string>;
  /** Defaults to 5000 ms. */
  timeoutMs?: number;
  /** Defaults to 1 MB; clamps response body. */
  maxBytes?: number;
  /** Forwarded to fetch. */
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BYTES = 1_048_576; // 1 MB

/**
 * Hostnames that are unconditionally blocked, regardless of `allowedHosts`.
 * These are resolved by cloud providers' internal resolvers and cannot safely
 * appear in any allowlist.
 */
const ALWAYS_BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',      // GCP instance metadata
  'metadata.internal',             // GCP alias used by some SDKs
  'instance-data',                 // AWS legacy alias
]);

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Returns true when `ip` should be blocked for the given `allowedHosts`.
 *
 * For loopback (127.x.x.x / ::1):
 *   - `::1` is ALWAYS blocked (we only support v4 loopback for Ollama).
 *   - `127.x.x.x` is blocked UNLESS `127.0.0.1` or `localhost` is in `allowedHosts`.
 *
 * For all other private / reserved ranges: always blocked.
 */
function isBlockedIp(ip: string, allowedHosts: string[]): boolean {
  // Cloud metadata — belt-and-suspenders (hostname is already caught above)
  if (ip === '169.254.169.254') return true;

  // IPv6 loopback — never allowed (we don't support ::1 loopback for loadOptions)
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return true;

  // IPv6 ULA (fc00::/7): fc__ and fd__
  if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return true;

  // IPv6 link-local (fe80::/10)
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;

  // Loopback 127.0.0.0/8 — allowed only when explicitly in the allowlist
  if (ip.startsWith('127.')) {
    const loopbackAllowed =
      allowedHosts.includes('127.0.0.1') || allowedHosts.includes('localhost');
    return !loopbackAllowed;
  }

  // Link-local 169.254.0.0/16
  if (ip.startsWith('169.254.')) return true;

  // RFC 1918 private ranges
  if (ip.startsWith('10.')) return true;
  if (ip.startsWith('192.168.')) return true;
  const r172 = /^172\.(\d+)\./.exec(ip);
  if (r172) {
    const octet = parseInt(r172[1], 10);
    if (octet >= 16 && octet <= 31) return true;
  }

  // RFC 6598 shared address space 100.64.0.0/10 (used by AWS NAT hairpin,
  // Tailscale, and carrier-grade NAT — reachable from svc but not public internet)
  const r100 = /^100\.(\d+)\./.exec(ip);
  if (r100) {
    const octet = parseInt(r100[1], 10);
    if (octet >= 64 && octet <= 127) return true;
  }

  return false;
}

/**
 * Returns true when `hostname` matches at least one entry in `allowedHosts`.
 *
 * Matching rules:
 * - Exact match: `'api.example.com'` matches only `api.example.com`.
 * - Wildcard subdomain: `'*.example.com'` matches `api.example.com` but NOT
 *   `example.com` (the bare apex) and NOT `api.sub.example.com` (multi-level).
 */
function hostnameMatchesAllowlist(hostname: string, allowedHosts: string[]): boolean {
  for (const entry of allowedHosts) {
    if (entry === hostname) return true;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1); // e.g. '.example.com'
      // Must end with the suffix AND be longer (i.e., have at least one label before it)
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) {
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Main export
// ---------------------------------------------------------------------------

/**
 * Fetches `url` subject to the SSRF guard rules documented at the top of this
 * file. Throws `AllowedHostsViolationError` or `BlockedIpError` on policy
 * violations; throws `DOMException('AbortError')` on timeout; throws `Error`
 * on scheme violations or body-size violations.
 *
 * Redirects are NOT followed. Callers receive 3xx responses as-is.
 */
export async function ssrfFetch(url: string, opts: SsrfFetchOptions): Promise<Response> {
  // Rule 1: URL parse
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }

  // Rule 2: Scheme check
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid scheme: ${parsed.protocol} — only http and https are allowed.`);
  }

  // URL.hostname for IPv6 literals includes brackets: '[::1]'.
  // Normalize to bracket-free form for all downstream comparisons.
  const rawHostname = parsed.hostname;
  const hostname = rawHostname.startsWith('[') && rawHostname.endsWith(']')
    ? rawHostname.slice(1, -1)
    : rawHostname;

  // Rule 4: Always-blocked hostnames (before allowlist so they can never be added)
  if (ALWAYS_BLOCKED_HOSTNAMES.has(hostname)) {
    throw new BlockedIpError(hostname);
  }

  // Rule 3: Allowlist check (using bracket-free hostname)
  if (!hostnameMatchesAllowlist(hostname, opts.allowedHosts)) {
    throw new AllowedHostsViolationError(hostname);
  }

  // Rule 5/6: Resolve to IP (v4 only via family:4) and check denylist.
  // Literal IPs skip DNS but still go through isBlockedIp.
  // The `resolveFn` option lets tests inject a stub so no real DNS queries fire.
  let resolvedIp: string;
  if (isIP(hostname) !== 0) {
    // Hostname is already a numeric IP literal (v4 or v6, bracket-free).
    resolvedIp = hostname;
  } else {
    // Rule 7-DNS: Resolve to IPv4 only. If the server only has an AAAA record
    // it will fail here rather than silently reaching an IPv6 address we didn't
    // validate. Callers that need IPv6 must ship a future guard revision.
    if (opts.resolveFn) {
      resolvedIp = await opts.resolveFn(hostname);
    } else {
      const record = await lookup(hostname, { family: 4 });
      resolvedIp = record.address;
    }
  }

  if (isBlockedIp(resolvedIp, opts.allowedHosts)) {
    throw new BlockedIpError(resolvedIp);
  }

  // Rule 8: Timeout + response body cap.
  // Rule 7 (no redirects): 'redirect: error' causes fetch to reject on any 3xx,
  // but the spec asks that callers receive the 3xx as-is so they can handle it.
  // We use 'redirect: manual' instead — the browser returns an opaque redirect
  // response; Node's undici returns a real Response with the 3xx status.
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  const fetchImpl = opts.fetchImpl ?? fetch;

  try {
    const res = await fetchImpl(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      body: opts.body,
      signal: controller.signal,
      redirect: 'manual', // Rule 7: never follow redirects automatically
    } as RequestInit);

    // Stream the body with a size cap.
    const reader = res.body?.getReader();
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    let total = 0;
    const chunks: Uint8Array[] = [];

    if (reader) {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            controller.abort();
            throw new Error(`Response body exceeded ${maxBytes} bytes`);
          }
          chunks.push(value);
        }
      }
    }

    // Reassemble the body so callers get a normal Response.
    // Buffer.concat is O(n) (single allocation + copies) vs the previous
    // reduce-based concat which was O(n²) (reallocates on every chunk).
    // Buffer is a Uint8Array subclass, so the Response constructor accepts it directly.
    const buf = Buffer.concat(chunks);

    return new Response(buf, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    });
  } finally {
    clearTimeout(timeout);
  }
}
