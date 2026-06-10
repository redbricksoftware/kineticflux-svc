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
 * ## DNS-rebinding mitigation (svc-10-F1)
 *
 * The old pattern — validate resolved IP then call `fetch(originalUrl)` — suffered a
 * classic TOCTOU: `fetch` / undici performs its OWN second DNS resolution on the
 * original hostname, which a short-TTL attacker record can flip between the guard
 * lookup and the connection attempt.
 *
 * The fix pins the connection to the validated IP(s) via an undici `Agent` with a
 * custom `connect.lookup` that returns ONLY the pre-validated addresses, bypassing
 * the system resolver entirely for that connection. The `Host` header and TLS SNI
 * are preserved because we only override address resolution, not the URL itself.
 *
 * When `opts.fetchImpl` is supplied (test injection), callers control the connection,
 * so pinning is their responsibility. In that case we fall back to the old single-IP
 * `resolveFn`-compatible path: validate the single returned IP and call `fetchImpl`
 * directly (no undici Agent, no second resolution, because the injected impl is a mock).
 */

import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import { Agent } from 'undici';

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
  'metadata.google.internal', // GCP instance metadata
  'metadata.internal', // GCP alias used by some SDKs
  'instance-data', // AWS legacy alias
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
    const loopbackAllowed = allowedHosts.includes('127.0.0.1') || allowedHosts.includes('localhost');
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
  const hostname = rawHostname.startsWith('[') && rawHostname.endsWith(']') ? rawHostname.slice(1, -1) : rawHostname;

  // Rule 4: Always-blocked hostnames (before allowlist so they can never be added)
  if (ALWAYS_BLOCKED_HOSTNAMES.has(hostname)) {
    throw new BlockedIpError(hostname);
  }

  // Rule 3: Allowlist check (using bracket-free hostname)
  if (!hostnameMatchesAllowlist(hostname, opts.allowedHosts)) {
    throw new AllowedHostsViolationError(hostname);
  }

  // Rule 5/6: Resolve IP(s) and check denylist.
  // Literal IPs skip DNS but still go through isBlockedIp.
  //
  // TWO paths keyed on whether `opts.fetchImpl` is supplied:
  //
  // A. Production path (no fetchImpl): resolve ALL addresses via `lookup({all:true})`
  //    ONCE, check every address against the denylist (block if ANY is private), then
  //    pin the undici Agent's `connect.lookup` to those validated addresses. undici
  //    therefore never performs a second resolution — the address it connects to is
  //    provably the address we validated (closes the DNS-rebinding TOCTOU, svc-10-F1).
  //
  // B. Test-injection path (fetchImpl supplied): callers control the connection so
  //    they own pinning. We validate a single IP returned by `resolveFn` (or a
  //    single-record v4 lookup) and call fetchImpl directly without an undici Agent.
  //    This is safe because the injected impl is a mock that does not perform real DNS.

  const isTestInjectionPath = !!opts.fetchImpl;
  let resolvedAddresses: Array<{ address: string; family: number }>;

  if (isIP(hostname) !== 0) {
    // Hostname is already a numeric IP literal (v4 or v6, bracket-free).
    // Pin to itself; no DNS resolution needed.
    const family = isIP(hostname) as 4 | 6;
    resolvedAddresses = [{ address: hostname, family }];
  } else if (isTestInjectionPath) {
    // Path B: test injection. Use resolveFn if provided, otherwise single-record v4 lookup.
    let singleIp: string;
    if (opts.resolveFn) {
      singleIp = await opts.resolveFn(hostname);
    } else {
      const record = await lookup(hostname, { family: 4 });
      singleIp = record.address;
    }
    resolvedAddresses = [{ address: singleIp, family: (isIP(singleIp) || 4) as 4 | 6 }];
  } else {
    // Production path (A): resolve ALL records once, validate all.
    let records: Array<{ address: string; family: number }>;
    try {
      records = await lookup(hostname, { all: true });
    } catch {
      // Fail closed — unresolvable host is treated the same as a blocked IP.
      throw new BlockedIpError(hostname);
    }
    if (records.length === 0) throw new BlockedIpError(hostname);
    resolvedAddresses = records;
  }

  // Check every resolved address against the denylist. Block if ANY is private
  // (mixed-record rebinding: even one private address in the set is dangerous).
  for (const { address } of resolvedAddresses) {
    if (isBlockedIp(address, opts.allowedHosts)) {
      throw new BlockedIpError(address);
    }
  }

  // Rule 8: Timeout + response body cap.
  // Rule 7 (no redirects): 'redirect: error' causes fetch to reject on any 3xx,
  // but the spec asks that callers receive the 3xx as-is so they can handle it.
  // We use 'redirect: manual' instead — the browser returns an opaque redirect
  // response; Node's undici returns a real Response with the 3xx status.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  // Production path (A): build a pinned undici Agent whose connect.lookup returns
  // ONLY the pre-validated addresses. This prevents undici from performing its own
  // second DNS resolution (the TOCTOU window that DNS rebinding exploits).
  // Test-injection path (B): use the caller-supplied fetchImpl directly.
  const pinnedAddresses = resolvedAddresses; // captured for the Agent closure
  let fetchImpl: typeof fetch;
  let pinnedAgent: Agent | undefined;

  if (opts.fetchImpl) {
    // Path B: test-injected mock, no undici Agent needed.
    fetchImpl = opts.fetchImpl;
  } else {
    // Path A: pin the connection via a custom undici Agent.
    pinnedAgent = new Agent({
      connect: {
        lookup(_hostname, _options, cb) {
          // Return the already-validated set, ignoring the system resolver entirely.
          cb(null, pinnedAddresses as Array<{ address: string; family: number }>);
        },
      },
    });
    fetchImpl = fetch;
  }

  try {
    const res = await (fetchImpl as typeof fetch & { (url: string, init?: RequestInit & { dispatcher?: Agent }): Promise<Response> })(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      body: opts.body,
      signal: controller.signal,
      redirect: 'manual', // Rule 7: never follow redirects automatically
      ...(pinnedAgent ? { dispatcher: pinnedAgent } : {}),
    });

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
    // Best-effort close the pinned Agent after the body has been consumed.
    // Do not let a teardown error mask the real result/throw.
    if (pinnedAgent) void pinnedAgent.close().catch(() => undefined);
  }
}
