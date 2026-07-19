import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent, fetch as undiciFetchImpl } from 'undici';
import ipaddr from 'ipaddr.js';
import { isBlockedIp, normalizeNumericHost } from '@kineticflux/shared-dto/network';
import { isDeployedEnv } from '../config/isDeployedEnv.js';

/**
 * The version-matched `fetch` that MUST be used with a {@link buildPinnedAgent}
 * `Agent`. The `Agent` comes from the `undici` PACKAGE (undici@8); `globalThis.fetch`
 * on Node 24/25 is Node's INTERNAL, different-version undici. Passing a package Agent
 * as `dispatcher` to the internal fetch throws `UND_ERR_INVALID_ARG` at connect time
 * (the custom `connect.lookup` contract differs between the two undici versions), so
 * every real pinned connection fails — silently, since callers catch and degrade.
 * Using undici's OWN `fetch` keeps the fetch and the Agent on the same undici version.
 *
 * undici's `fetch` is runtime-identical to the standard fetch, so we expose it under
 * the global `fetch` type to keep every call site + `consume` callback on the standard
 * DOM `RequestInit`/`Response` types. Exported so `components/services/ssrfGuard.ts`
 * (which builds the same pinned Agent) uses the exact same version-matched fetch.
 */
export const pinnedFetch: typeof fetch = undiciFetchImpl as unknown as typeof fetch;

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
  /**
   * Opt-in, dev-only escape hatch: permit loopback / RFC-1918 / other otherwise-
   * blocked private targets. Honored ONLY when {@link isDeployedEnv} is false, so
   * production/staging remain fully strict regardless of this flag. Set by the
   * PLATFORM_ADMIN-gated local-Ollama probe (`listOllamaModels`) so a developer can
   * point Assist at a locally-running Ollama during development. Scheme and userinfo
   * checks are NOT relaxed. Defaults to false.
   */
  allowPrivateTargets?: boolean;
}

/**
 * Maximum number of redirect hops followed in `redirect:'follow'` mode before
 * bailing out. Mirrors the runner's `MAX_FOLLOW_REDIRECTS` (RUN-SEC-015) so the
 * two egress primitives cap redirect chains identically. A chain longer than
 * this throws (redirect loop / abuse guard).
 */
const MAX_REDIRECT_HOPS = 5;

/**
 * Thrown when a `redirect:'follow'` chain exceeds {@link MAX_REDIRECT_HOPS}, or
 * when a caller that passed `redirect:'error'` receives an actual redirect. This
 * is deliberately NOT an {@link SsrfPolicyError} — the redirect target itself may
 * be perfectly public; the failure is "too many hops" / "redirects not permitted",
 * a transport-policy condition callers classify as they would any other fetch
 * error (a genuine SSRF-blocked hop still surfaces as `SsrfPolicyError`, thrown by
 * `resolveAndValidatePinnedTarget` when the next hop re-validates to a blocked IP).
 */
export class RedirectPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedirectPolicyError';
  }
}

/**
 * Return a shallow copy of `headers` with every `content-*` request header
 * removed. Used on a 301/302/303 downgrade, where the method drops to GET and the
 * body is dropped — the stale `Content-Type` / `Content-Length` / `Content-*`
 * headers must go with it (matches WHATWG fetch + curl/browser behavior). Header
 * names are compared case-insensitively.
 */
function stripContentHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(headers ?? {}).forEach((value, key) => {
    if (key.toLowerCase().startsWith('content-')) return;
    out[key] = value;
  });
  return out;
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
 *
 * `allowPrivateTargets` relaxes ONLY the loopback-hostname and blocked-IP checks,
 * and ONLY in a non-deployed env (see {@link isDeployedEnv}). Scheme/userinfo checks
 * and single-resolution IP pinning are always enforced.
 */
export async function resolveAndValidatePinnedTarget(rawUrl: string, field = 'url', allowPrivateTargets = false): Promise<PinnedTarget> {
  // Effective allowance: the opt-in flag is inert in production/staging, so a
  // relaxation is only ever possible on a developer's machine.
  const allowPrivate = allowPrivateTargets && !isDeployedEnv();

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
  if (!allowPrivate && (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === 'localhost.localdomain')) {
    throw new SsrfPolicyError(`${field}: host not allowed`);
  }

  const normalized = normalizeNumericHost(hostname);

  // Literal IP (after numeric normalization / IPv6): validate directly, no DNS,
  // so there is no second-resolution window to rebind. Pin to the literal itself.
  if (ipaddr.isValid(normalized)) {
    if (!allowPrivate && isBlockedIp(normalized)) throw new SsrfPolicyError(`${field}: host not allowed`);
    const family = ipaddr.parse(normalized).kind() === 'ipv6' ? 6 : 4;
    return { url: rawUrl, addresses: [{ address: normalized, family }] };
  }

  // DNS name: resolve ALL addresses ONCE, reject if ANY is blocked (rebinding /
  // mixed records), and pin the connection to exactly these validated addresses.
  // Even under the dev carve-out we still resolve exactly once and pin to the
  // result, so DNS-rebinding is never reintroduced — we only skip the blocklist.
  let results: Array<{ address: string; family: number }>;
  try {
    results = await resolveAllAddresses(normalized);
  } catch {
    // Fail closed in the same generic shape (don't leak DNS existence).
    throw new SsrfPolicyError(`${field}: host not allowed`);
  }
  if (!allowPrivate) {
    for (const { address } of results) {
      if (isBlockedIp(address)) throw new SsrfPolicyError(`${field}: host not allowed`);
    }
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
 * REDIRECT SAFETY (SVC-SEC-003 / SVC-SEC-080 — svc mirror of runner RUN-SEC-015):
 * the underlying `pinnedFetch` is ALWAYS invoked with `redirect:'manual'` — the
 * caller's `init.redirect` is overridden at the undici level and never spread in,
 * so undici can never auto-follow a `Location` header. Auto-follow is the whole
 * bug: the pinned `Agent`'s `connect.lookup` only intercepts HOSTNAMES, so a
 * `302 → http://169.254.169.254/…` (an IP literal in `Location`) would be followed
 * straight past the pin to the metadata service. Instead we follow redirects
 * MANUALLY, re-running `resolveAndValidatePinnedTarget` + building a fresh pinned
 * `Agent` on EVERY hop (so each redirect target is SSRF-validated and pinned), and
 * we honor the caller's INTENDED redirect policy via `init.redirect`:
 *   - `'follow'` (or unset — fetch's own default): follow up to
 *     {@link MAX_REDIRECT_HOPS} hops, re-pinning each. 301/302/303 downgrade the
 *     method to GET and drop the body + `content-*` headers; 307/308 preserve
 *     method + body (RFC 7231 §6.4 + real-world client convention). A blocked
 *     redirect target throws `SsrfPolicyError` at the re-validation step; an
 *     over-long chain throws {@link RedirectPolicyError}.
 *   - `'manual'`: the redirect response is handed straight to `consume` (undici
 *     already surfaces the real 3xx status + `Location`), so callers that inspect
 *     the 3xx themselves (OAuth token mint, Ollama probe) keep working unchanged.
 *   - `'error'`: an actual redirect throws {@link RedirectPolicyError} (belt for
 *     the webhook processors — they can never follow even if the follow default
 *     is ever changed).
 *
 * The dev-only `allowPrivateTargets` carve-out is applied identically on EVERY
 * hop, so per-hop re-validation is never stricter than the initial request (local
 * Ollama redirects still work in dev; deployed envs stay strict on every hop).
 *
 * @throws {SsrfPolicyError} on any SSRF policy violation (before a socket opens),
 *   including a redirect hop that re-validates to a blocked target.
 * @throws {RedirectPolicyError} on an over-long follow chain, or a redirect seen
 *   under `redirect:'error'`.
 */
export async function fetchPinned<T>(rawUrl: string, init: RequestInit, consume: (resp: Response) => Promise<T>, options: FetchPinnedOptions = {}): Promise<T> {
  const field = options.field ?? 'url';
  const allowPrivateTargets = options.allowPrivateTargets ?? false;
  // The caller's DECLARED redirect intent drives the manual loop below. The
  // undici-level redirect is forced to 'manual' unconditionally (see the hop
  // fetch) — this only decides what WE do with a 3xx.
  const requestedRedirect: RequestRedirect = init.redirect ?? 'follow';

  // Mutable per-hop request state, seeded from the caller's init.
  let currentUrl = rawUrl;
  let currentMethod = init.method ?? 'GET';
  let currentBody = init.body;
  let currentHeaders: HeadersInit | undefined = init.headers;

  for (let hop = 0; ; hop++) {
    const { url, addresses } = await resolveAndValidatePinnedTarget(currentUrl, field, allowPrivateTargets);
    const agent = buildPinnedAgent(addresses);

    let resp: Response;
    try {
      // pinnedFetch (undici's own fetch) — NOT globalThis.fetch — so the dispatcher
      // Agent is version-matched (see pinnedFetch docs; global.fetch throws
      // UND_ERR_INVALID_ARG with a package Agent on Node 24/25). The per-hop
      // method/headers/body (which change on a downgrade) and `redirect:'manual'`
      // are set AFTER the `...init` spread so they override the caller's values —
      // `redirect` in particular is forced to 'manual' (never the caller's value)
      // so undici hands us the 3xx instead of auto-following it unpinned.
      resp = await pinnedFetch(url, {
        ...init,
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        redirect: 'manual',
        // undici dispatcher option is not yet in the standard fetch RequestInit type.
        dispatcher: agent,
      } as RequestInit & { dispatcher: Agent });
    } catch (err) {
      void agent.close().catch(() => undefined);
      throw err;
    }

    // A hop is a "redirect to follow" only when it carries a redirect status AND a
    // Location. A 3xx without Location (e.g. 304) is terminal — handed to consume.
    const location = resp.status >= 300 && resp.status < 400 ? resp.headers.get('location') : null;
    if (location) {
      if (requestedRedirect === 'manual') {
        // Caller inspects the 3xx itself — do not follow.
        try {
          return await consume(resp);
        } finally {
          void agent.close().catch(() => undefined);
        }
      }
      // 'error' or 'follow': we are NOT returning this 3xx body. Drain + close the
      // hop's Agent (an un-drained body holds the socket open) before we throw/loop.
      await resp.body?.cancel().catch(() => undefined);
      void agent.close().catch(() => undefined);

      if (requestedRedirect === 'error') {
        throw new RedirectPolicyError(`${field}: redirect not allowed (status ${resp.status.toString()})`);
      }
      // 'follow': bounded, re-pinned manual follow.
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new RedirectPolicyError(`${field}: too many redirects (>${MAX_REDIRECT_HOPS.toString()})`);
      }
      // 301/302/303 → GET + drop body + drop content-* headers. 307/308 → preserve.
      if (resp.status !== 307 && resp.status !== 308) {
        currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders = stripContentHeaders(currentHeaders);
      }
      // Resolve relative Location against the current URL; the next iteration
      // re-validates + re-pins it, so a private/metadata target throws there.
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    // Terminal (non-redirect) response — keep the Agent alive across consume; the
    // finally closes it only after the body has been read.
    try {
      return await consume(resp);
    } finally {
      // Best-effort close AFTER the body has been consumed; do not let a teardown
      // error mask the real result/throw.
      void agent.close().catch(() => undefined);
    }
  }
}
