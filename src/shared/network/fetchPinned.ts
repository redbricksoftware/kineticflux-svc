import { lookup as dnsLookup } from 'node:dns/promises';
import { Agent, fetch as undiciFetchImpl } from 'undici';
import ipaddr from 'ipaddr.js';
import { isBlockedIp, normalizeNumericHost } from '@kineticflux/shared-dto/network';
import { isDeployedEnv } from '../config/isDeployedEnv.js';
import { isDnsUnavailable } from './dnsUnavailable.js';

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

/** DNS gave no answer. It can do so in a moment, unlike an address that is not allowed or a name that does not exist. */
export class DnsUnavailableError extends SsrfPolicyError {}

/**
 * RES-SVC-9: overall wall-clock budget applied to EVERY `fetchPinned` call.
 *
 * `fetchPinned` used to forward `init` verbatim and impose no bound of its own,
 * so a caller that forgot `signal` got an unbounded hang against a blackholed
 * host — `listOllamaModels` was exactly that, reachable from two authenticated
 * endpoints. Its sibling primitive `ssrfGuard.ssrfFetch` has always defaulted to
 * 5s; the two disagreeing was the gap.
 *
 * 30s (not 5s) because the existing callers are OAuth token mints and webhook
 * deliveries against arbitrary customer endpoints, and the ones that care
 * already pass a tighter `init.signal` — which still wins, since the two are
 * composed with `AbortSignal.any` and the FIRST to fire aborts the request.
 * There is deliberately NO way to disable it: a malformed or non-positive
 * `timeoutMs` falls back to this default rather than to "unbounded".
 */
export const DEFAULT_FETCH_PINNED_TIMEOUT_MS = 30_000;

/**
 * How much of an answer `consume` may read unless the caller says otherwise. One process serves
 * everybody, and nothing that svc asks for this way is larger. Like the time, it cannot be switched off.
 */
export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * Thrown when a response body exceeds the caller's `maxResponseBytes`. The
 * stream is errored MID-READ (and the upstream socket cancelled), so the bytes
 * past the cap are never buffered — a post-hoc `slice()` on an
 * already-materialized body would bound nothing.
 */
export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response body exceeded ${maxBytes.toString()} bytes`);
    this.name = 'ResponseTooLargeError';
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
  /**
   * Overall budget for the WHOLE interaction — every redirect hop plus the
   * `consume` body read — not a per-hop timeout. Defaults to
   * {@link DEFAULT_FETCH_PINNED_TIMEOUT_MS}; a non-positive or malformed value
   * falls back to it rather than removing the bound.
   */
  timeoutMs?: number;
  /**
   * Streaming cap on the response body handed to `consume`. Defaults to
   * {@link DEFAULT_MAX_RESPONSE_BYTES}.
   * `consume` receives a `Response` whose body errors with
   * {@link ResponseTooLargeError} the moment the cap is crossed, cancelling the
   * upstream stream.
   */
  maxResponseBytes?: number;
}

/**
 * Wrap `resp` so its body errors once `maxBytes` have been read, cancelling the
 * source stream. Mirrors the cap in `components/services/ssrfGuard.ts`, but
 * streaming rather than buffer-then-check so a hostile endpoint can never make
 * svc materialize an unbounded body first.
 */
export function capResponseBody(resp: Response, maxBytes: number): Response {
  if (!resp.body) return resp;
  let total = 0;
  const capped = resp.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          // Errors the readable side (so `consume`'s .json()/.text() rejects)
          // AND makes pipeThrough cancel the upstream socket.
          controller.error(new ResponseTooLargeError(maxBytes));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
  // Spread the headers into a plain entry list: `resp` comes from undici's own
  // `fetch`, and handing its Headers instance to the global Response
  // constructor relies on cross-instance brand checks we don't need to bet on.
  return new Response(capped, { status: resp.status, statusText: resp.statusText, headers: [...resp.headers] });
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

/**
 * Request headers that carry credentials and MUST NOT cross an origin boundary on
 * a redirect. Lower-cased (a `Headers` iteration yields lower-cased names) so the
 * membership test is case-insensitive.
 */
const CREDENTIAL_HEADER_NAMES = new Set(['authorization', 'cookie', 'proxy-authorization']);

/**
 * Strip credential-bearing request headers (`Authorization`, `Cookie`,
 * `Proxy-Authorization`) when a redirect crosses an ORIGIN boundary — i.e. the
 * scheme+host+port of `toUrl` differs from `fromUrl`. Matches WHATWG fetch + curl:
 * a security primitive whose default redirect mode is `follow` must not leak the
 * caller's bearer token / session cookie to a different origin the redirect points
 * at. Applies to ALL redirect statuses, INCLUDING 307/308 (which otherwise preserve
 * every request header verbatim) — credential stripping is a SEPARATE, cross-origin-
 * triggered step, distinct from the 301/302/303 content-header downgrade above.
 *
 * Same-origin redirects keep every header (returned unchanged). On a cross-origin
 * strip the `HeadersInit` (a plain object, an array of `[name, value]` tuples, or a
 * `Headers`) is normalized to a plain object, matching {@link stripContentHeaders}.
 * A malformed URL cannot be proven same-origin, so it fails closed (strips).
 */
function stripCredentialHeadersIfCrossOrigin(headers: HeadersInit | undefined, fromUrl: string, toUrl: string): HeadersInit | undefined {
  let sameOrigin: boolean;
  try {
    sameOrigin = new URL(fromUrl).origin === new URL(toUrl).origin;
  } catch {
    sameOrigin = false;
  }
  if (sameOrigin) return headers;
  const out: Record<string, string> = {};
  new Headers(headers ?? {}).forEach((value, key) => {
    if (CREDENTIAL_HEADER_NAMES.has(key.toLowerCase())) return;
    out[key] = value;
  });
  return out;
}

/**
 * True when `body` is a ONE-SHOT (single-consumption) request body that cannot be
 * safely re-sent to a second hop. A web `ReadableStream` — and undici's accepted Node
 * `Readable` — is consumed as hop N's request is written, so re-spreading the same
 * reference into hop N+1 would send an empty / already-errored body. String / Buffer /
 * Uint8Array / ArrayBuffer / URLSearchParams / Blob are all re-readable and return
 * false. We deliberately do NOT buffer streams to work around this (that would defeat
 * streaming and reintroduce the unbounded-memory risk); callers that must follow a
 * 307/308 pass a buffered body instead.
 */
function isOneShotBody(body: unknown): boolean {
  if (body instanceof ReadableStream) return true;
  // undici also accepts a Node Readable as a body; duck-type it (a Readable exposes
  // both `.pipe` and `.read`) so we catch it without importing node:stream here.
  return typeof body === 'object' && body !== null && typeof (body as { pipe?: unknown }).pipe === 'function' && typeof (body as { read?: unknown }).read === 'function';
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
  } catch (err) {
    throw new Error(`DNS resolution failed for ${hostname}`, { cause: err });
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
  } catch (err) {
    // Fail closed in the same generic shape (don't leak DNS existence).
    throw isDnsUnavailable(err) ? new DnsUnavailableError(`${field}: host not allowed`) : new SsrfPolicyError(`${field}: host not allowed`);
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
        // Only after this has returned, as dns.lookup does: Node connects from inside the
        // callback, and if that fails at once (no route), undici cannot listen for the
        // error yet and the uncaught error ends the process. (runner-225-01)
        process.nextTick(cb, null, addresses);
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
 *     method + body (RFC 7231 §6.4 + real-world client convention) but REJECT a
 *     one-shot streaming body with {@link RedirectPolicyError} (it was already
 *     consumed by the prior hop and we never buffer it). A redirect that crosses an
 *     ORIGIN boundary (scheme+host+port) additionally STRIPS credential headers
 *     (`Authorization` / `Cookie` / `Proxy-Authorization`) before the next hop, for
 *     every status incl. 307/308 (WHATWG fetch + curl). A blocked redirect target
 *     throws `SsrfPolicyError` at the re-validation step; an over-long chain throws
 *     {@link RedirectPolicyError}.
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
 * BOUNDS (RES-SVC-9): every call carries an overall
 * {@link DEFAULT_FETCH_PINNED_TIMEOUT_MS} deadline covering all hops AND the
 * `consume` body read, composed with the caller's `init.signal` via
 * `AbortSignal.any` (whichever fires first wins). An already-aborted
 * `init.signal` throws its reason immediately, before the un-abortable DNS
 * lookup. `options.maxResponseBytes` caps the body mid-stream, at 1 MB by default.
 *
 * @throws {SsrfPolicyError} on any SSRF policy violation (before a socket opens),
 *   including a redirect hop that re-validates to a blocked target.
 * @throws {RedirectPolicyError} on an over-long follow chain, or a redirect seen
 *   under `redirect:'error'`.
 */
export async function fetchPinned<T>(rawUrl: string, init: RequestInit, consume: (resp: Response) => Promise<T>, options: FetchPinnedOptions = {}): Promise<T> {
  // FIRST line, ahead of everything: DNS resolution below is an un-abortable
  // `dns.promises.lookup` on the libuv threadpool, and `AbortSignal.any` on an
  // already-aborted signal would not stop it — a pre-aborted caller would still
  // pay a full resolver timeout before anything noticed.
  if (init.signal?.aborted) throw init.signal.reason;

  const field = options.field ?? 'url';
  const allowPrivateTargets = options.allowPrivateTargets ?? false;
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_FETCH_PINNED_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  // One deadline for the WHOLE interaction (all hops + the body read), composed
  // with the caller's own signal so whichever fires first wins.
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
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
        // RES-SVC-9: the composed deadline replaces the caller's raw signal —
        // it already INCLUDES it (AbortSignal.any), so a caller-supplied
        // tighter budget still aborts at its own moment.
        signal,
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
          return await consume(capResponseBody(resp, maxResponseBytes));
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
      // Resolve the relative Location against the current URL up front: BOTH the
      // 307/308 stream-body rejection and the cross-origin credential strip below key
      // off the current-hop origin vs. this target's, and both mutate currentHeaders.
      const nextUrl = new URL(location, currentUrl).toString();

      if (resp.status !== 307 && resp.status !== 308) {
        // 301/302/303 → downgrade to GET, drop the body + stale content-* headers.
        currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders = stripContentHeaders(currentHeaders);
      } else if (isOneShotBody(currentBody)) {
        // 307/308 MUST preserve method + body (RFC 7231 §6.4.7/§6.4.8), but a one-shot
        // stream body was already consumed by THIS hop's request and cannot be re-sent
        // to the next. Buffering it would defeat streaming and reintroduce unbounded
        // memory, so fail loudly instead of silently re-spreading a consumed reference.
        throw new RedirectPolicyError(
          `${field}: a streaming request body cannot survive a ${resp.status.toString()} redirect (the one-shot stream was already consumed by the previous hop; use a buffered body — string/Buffer/Uint8Array/URLSearchParams — to follow 307/308 redirects)`,
        );
      }
      // A redirect crossing an ORIGIN boundary (scheme+host+port) must NOT forward
      // credential-bearing request headers (Authorization / Cookie / Proxy-
      // Authorization) to the new origin — matches WHATWG fetch + curl. Runs for ALL
      // statuses, INCLUDING 307/308 which otherwise preserve every header. Same-origin
      // redirects keep them.
      currentHeaders = stripCredentialHeadersIfCrossOrigin(currentHeaders, currentUrl, nextUrl);

      // The next iteration re-validates + re-pins nextUrl, so a private/metadata
      // target throws there.
      currentUrl = nextUrl;
      continue;
    }

    // Terminal (non-redirect) response — keep the Agent alive across consume; the
    // finally closes it only after the body has been read.
    try {
      return await consume(capResponseBody(resp, maxResponseBytes));
    } finally {
      // Best-effort close AFTER the body has been consumed; do not let a teardown
      // error mask the real result/throw.
      void agent.close().catch(() => undefined);
    }
  }
}
