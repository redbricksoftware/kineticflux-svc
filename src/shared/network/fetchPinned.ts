import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent } from 'undici';
import ipaddr from 'ipaddr.js';
import { isBlockedIp, normalizeNumericHost } from '@kineticflux/shared-dto/network';

/**
 * SSRF-safe `fetch` that closes the DNS-rebinding TOCTOU window (svc-flows-runs-1
 * / THEME-DNS-REBIND).
 *
 * The old pattern — `await assertPublicUrlAsync(url); await fetch(url)` — performs
 * TWO independent DNS resolutions: one inside the guard (validated) and a second,
 * unvalidated one inside `fetch`/undici when it opens the socket. A hostname whose
 * A/AAAA record flips between the two lookups (classic DNS rebinding) passes the
 * guard but connects to a private / loopback / metadata IP.
 *
 * `fetchPinned` resolves the hostname EXACTLY ONCE, validates every returned
 * address against the shared `isBlockedIp` blocklist (loopback / RFC-1918 /
 * link-local / metadata / etc.), and then pins the connection to those validated
 * addresses via an undici `Agent` with a custom `connect.lookup`. undici therefore
 * never performs its own second resolution — the IP it connects to is provably the
 * IP we validated. The original Host header / TLS servername is preserved by
 * `fetch` (we only override address resolution, not the URL), so virtual-hosted and
 * TLS-SNI targets keep working.
 *
 * Behavior parity with `assertPublicUrlAsync`:
 *  - scheme allowlist (http/https only) and userinfo rejection are enforced here;
 *  - literal-IP and loopback-hostname rejection are enforced here;
 *  - numeric IPv4 forms (decimal / hex / octal) are normalized before the check;
 *  - rejection messages use the same generic `<field>: host not allowed` shape so
 *    we never leak whether an internal hostname exists or what it resolved to.
 *
 * Throws a plain `Error` on any policy violation (caller maps to its own
 * permanent/retryable classification — an SSRF block is permanent).
 */

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);

/**
 * Thrown when a URL is rejected by SSRF policy (blocked scheme/userinfo, loopback
 * hostname, blocked IP, or unresolvable host) — i.e. BEFORE any socket is opened.
 * Callers distinguish this from transient network failures to classify retryability
 * (an SSRF block is permanent; a connection reset is retryable).
 */
export class SsrfPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfPolicyError';
  }
}

export interface FetchPinnedOptions {
  field?: string;
}

interface PinnedTarget {
  /** parsed URL with an unchanged hostname (Host header / SNI preserved) */
  url: string;
  /** validated addresses to pin the connection to */
  addresses: ReadonlyArray<{ address: string; family: number }>;
}

/**
 * Resolve every A/AAAA record for `hostname` in a single DNS lookup (`all: true`).
 * Exported so other DNS-pinning SSRF guards (`components/services/ssrfGuard.ts`)
 * share the exact same one-shot resolution step instead of re-implementing it
 * (SVC-QUAL-002) — resolving exactly once is what closes the DNS-rebinding
 * TOCTOU that `isBlockedIp` + a pinned Agent then guard against. Throws a plain
 * `Error` when the name is unresolvable or returns zero records (fail closed);
 * callers map that to their own error taxonomy.
 */
export async function resolveAllAddresses(hostname: string): Promise<Array<{ address: string; family: number }>> {
  let results: Array<{ address: string; family: number }>;
  try {
    results = await dnsLookup(hostname, { all: true });
  } catch {
    throw new Error(`DNS resolution failed for ${hostname}`);
  }
  if (results.length === 0) throw new Error(`DNS resolution returned no records for ${hostname}`);
  return results;
}

/**
 * Resolve + validate a URL once, returning the validated addresses to pin to.
 * Exported for unit testing the validation logic in isolation. Throws on any
 * policy violation (blocked scheme, userinfo, loopback hostname, blocked IP,
 * unresolvable host).
 */
export async function resolveAndValidatePinnedTarget(rawUrl: string, field = 'url'): Promise<PinnedTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfPolicyError(`${field}: not a valid URL`);
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) throw new SsrfPolicyError(`${field}: host not allowed`);
  if (parsed.username || parsed.password) throw new SsrfPolicyError(`${field}: host not allowed`);

  let hostname = parsed.hostname.toLowerCase();
  // strip IPv6 brackets that URL leaves on .hostname for [::1]
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === 'localhost.localdomain') {
    throw new SsrfPolicyError(`${field}: host not allowed`);
  }

  const normalized = normalizeNumericHost(hostname);

  // Literal IP (after numeric normalization / IPv6): validate directly, no DNS,
  // so there is no second-resolution window to rebind. Pin to the literal itself.
  if (ipaddr.isValid(normalized)) {
    if (isBlockedIp(normalized)) throw new SsrfPolicyError(`${field}: host not allowed`);
    const family = ipaddr.parse(normalized).kind() === 'ipv6' ? 6 : 4;
    return { url: rawUrl, addresses: [{ address: normalized, family }] };
  }

  // DNS name: resolve ALL addresses ONCE, reject if ANY is blocked (rebinding /
  // mixed records), and pin the connection to exactly these validated addresses.
  let results: Array<{ address: string; family: number }>;
  try {
    results = await resolveAllAddresses(normalized);
  } catch {
    // Fail closed in the same generic shape (don't leak DNS existence).
    throw new SsrfPolicyError(`${field}: host not allowed`);
  }
  for (const { address } of results) {
    if (isBlockedIp(address)) throw new SsrfPolicyError(`${field}: host not allowed`);
  }
  return { url: rawUrl, addresses: results };
}

/**
 * Build an undici `Agent` whose connector resolves to a FIXED set of pre-validated
 * addresses, ignoring the system resolver. This is the mechanism that prevents a
 * second (unvalidated) DNS lookup at connection time. Exported so other DNS-pinning
 * SSRF guards (`components/services/ssrfGuard.ts`) share this exact construction
 * instead of re-implementing it (SVC-QUAL-002).
 */
export function buildPinnedAgent(addresses: ReadonlyArray<{ address: string; family: number }>): Agent {
  return new Agent({
    connect: {
      lookup(_hostname, _options, cb) {
        // undici passes { all: true }; the connector expects an array of
        // { address, family }. Return the already-validated set.
        cb(null, addresses as Array<{ address: string; family: number }>);
      },
    },
  });
}

/**
 * SSRF-safe fetch with single-resolution IP pinning. Drop-in for the
 * `assertPublicUrlAsync(url)` + `fetch(url, init)` pair.
 *
 * Takes a `consume` callback that receives the `Response` and reads whatever it
 * needs from the body. The pinned `Agent` is kept alive for the WHOLE interaction
 * (including body reads) and only closed after `consume` settles — closing it
 * before the body is drained would abort the response stream. This is why the API
 * is callback-shaped rather than returning the bare `Response`.
 *
 * @throws plain `Error` on any SSRF policy violation (before any fetch is issued).
 */
export async function fetchPinned<T>(rawUrl: string, init: RequestInit, consume: (resp: Response) => Promise<T>, options: FetchPinnedOptions = {}): Promise<T> {
  const field = options.field ?? 'url';
  const { url, addresses } = await resolveAndValidatePinnedTarget(rawUrl, field);
  const agent = buildPinnedAgent(addresses);
  try {
    const resp = await fetch(url, {
      ...init,
      // undici dispatcher option is not yet in the standard fetch RequestInit type.
      dispatcher: agent,
    } as RequestInit & { dispatcher: Agent });
    return await consume(resp);
  } finally {
    // Best-effort close AFTER the body has been consumed; do not let a teardown
    // error mask the real result/throw.
    void agent.close().catch(() => undefined);
  }
}
