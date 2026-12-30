import { jest as jestEsm } from '@jest/globals';

// Mock node:dns/promises.lookup so we can model a DNS-rebinding host (record flips
// between resolutions) and assert the SINGLE-resolution pinning closes the TOCTOU.
const dns = { lookup: jest.fn() };
jestEsm.unstable_mockModule('node:dns/promises', () => ({ lookup: dns.lookup }));

// Mock undici.Agent so we can capture the pinned `connect.lookup` and confirm fetch
// is invoked with a dispatcher (no second resolution path).
const agentInstances: Array<{ connect: { lookup: unknown }; close: jest.Mock }> = [];
class FakeAgent {
  connect: { lookup: unknown };
  close = jest.fn(() => Promise.resolve(undefined));
  constructor(opts: { connect: { lookup: unknown } }) {
    this.connect = opts.connect;
    agentInstances.push(this);
  }
}
// fetchPinned now uses undici's OWN `fetch` (pinnedFetch), version-matched to the
// package Agent — NOT globalThis.fetch. So the mock must provide `fetch` too, and it
// must be declared BEFORE the dynamic import below (the factory runs at import time —
// referencing an as-yet-uninitialized const would hit the TDZ).
const fetchMock = jest.fn();
jestEsm.unstable_mockModule('undici', () => ({ Agent: FakeAgent, fetch: fetchMock }));

const { fetchPinned, resolveAndValidatePinnedTarget, SsrfPolicyError, RedirectPolicyError, ResponseTooLargeError } = await import('./fetchPinned.js');

/**
 * An answer of the mocked undici `fetch`. Redirects set `location`; terminal responses set `body`.
 */
function mockResp(opts: { status: number; location?: string; body?: string }): Response {
  return new Response(opts.body ?? '', { status: opts.status, headers: opts.location ? { location: opts.location } : {} });
}

describe('resolveAndValidatePinnedTarget', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
  });

  it('rejects non-http(s) schemes', async () => {
    await expect(resolveAndValidatePinnedTarget('file:///etc/passwd', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('rejects URLs carrying userinfo', async () => {
    await expect(resolveAndValidatePinnedTarget('https://user:pass@example.com/', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('rejects loopback hostname without any DNS lookup', async () => {
    await expect(resolveAndValidatePinnedTarget('http://localhost/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('rejects a literal private IP without DNS', async () => {
    await expect(resolveAndValidatePinnedTarget('http://169.254.169.254/latest/meta-data', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(dns.lookup).not.toHaveBeenCalled();
  });

  it('rejects a decimal-encoded private IP (numeric normalization)', async () => {
    // 2130706433 === 127.0.0.1
    await expect(resolveAndValidatePinnedTarget('http://2130706433/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('resolves a public host ONCE and pins to the validated addresses', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    const target = await resolveAndValidatePinnedTarget('https://example.com/hook', 'u');
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(target.addresses).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('rejects when ANY resolved address is blocked (mixed-record rebinding)', async () => {
    dns.lookup.mockResolvedValueOnce([
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ]);
    await expect(resolveAndValidatePinnedTarget('https://rebind.test/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('fails closed on an unresolvable host', async () => {
    dns.lookup.mockRejectedValueOnce(new Error('ENOTFOUND'));
    await expect(resolveAndValidatePinnedTarget('https://nope.test/x', 'u')).rejects.toBeInstanceOf(SsrfPolicyError);
  });
});

describe('resolveAndValidatePinnedTarget — allowPrivateTargets dev carve-out (ASSIST-OLLAMA-LOCAL)', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
  });
  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('permits a literal loopback IP (no DNS) when the flag is set in a non-deployed env', async () => {
    process.env.NODE_ENV = 'test';
    const target = await resolveAndValidatePinnedTarget('http://127.0.0.1:11434/api/tags', 'baseUrl', true);
    expect(dns.lookup).not.toHaveBeenCalled();
    expect(target.addresses).toEqual([{ address: '127.0.0.1', family: 4 }]);
  });

  it('permits the localhost hostname (resolving + pinning to loopback) when the flag is set in dev', async () => {
    process.env.NODE_ENV = 'development';
    dns.lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    const target = await resolveAndValidatePinnedTarget('http://localhost:11434/api/tags', 'baseUrl', true);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
    expect(target.addresses).toEqual([{ address: '127.0.0.1', family: 4 }]);
  });

  it('permits an RFC-1918 LAN host when the flag is set in dev', async () => {
    process.env.NODE_ENV = 'development';
    const target = await resolveAndValidatePinnedTarget('http://192.168.1.50:11434/api/tags', 'baseUrl', true);
    expect(target.addresses).toEqual([{ address: '192.168.1.50', family: 4 }]);
  });

  it('IGNORES the flag in a deployed env — loopback is still blocked in production', async () => {
    process.env.NODE_ENV = 'production';
    await expect(resolveAndValidatePinnedTarget('http://127.0.0.1:11434/api/tags', 'baseUrl', true)).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('IGNORES the flag in a deployed env — loopback is still blocked in staging', async () => {
    process.env.NODE_ENV = 'staging';
    await expect(resolveAndValidatePinnedTarget('http://localhost:11434/api/tags', 'baseUrl', true)).rejects.toBeInstanceOf(SsrfPolicyError);
  });

  it('still blocks loopback in dev when the flag is NOT set (default strict)', async () => {
    process.env.NODE_ENV = 'development';
    await expect(resolveAndValidatePinnedTarget('http://127.0.0.1:11434/api/tags', 'baseUrl')).rejects.toBeInstanceOf(SsrfPolicyError);
  });
});

describe('fetchPinned', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
    // fetchPinned calls undici's `fetch` (mocked above as fetchMock), not global.fetch.
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: () => Promise.resolve('ok') });
  });

  it.each<RequestInit['redirect']>(['error', 'manual'])('reads at most 1 MB when the caller names no limit (redirect: %s)', async (redirect) => {
    const read = (bytes: number): Promise<number> => {
      fetchMock.mockResolvedValueOnce(new Response('x'.repeat(bytes)));
      return fetchPinned('https://93.184.216.34/list', { redirect }, async (r) => (await r.text()).length);
    };
    await expect(read(1024 * 1024)).resolves.toBe(1024 * 1024);
    await expect(read(1024 * 1024 + 1)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });

  it('DNS-rebinding TOCTOU is closed: the connection is pinned to the validated IP, undici never re-resolves', async () => {
    // First (and only) resolution returns a PUBLIC IP and passes validation.
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);

    await fetchPinned('https://victim.test/hook', { method: 'POST' }, (r) => Promise.resolve(r.status));

    // Exactly one resolution happened (no second lookup that a rebind could exploit).
    expect(dns.lookup).toHaveBeenCalledTimes(1);

    // fetch was given a dispatcher (the pinned Agent).
    const [, init] = fetchMock.mock.calls[0] as [string, { dispatcher?: unknown }];
    expect(init.dispatcher).toBeDefined();

    // The Agent's pinned lookup returns the validated address regardless of what
    // the system resolver would now say (the rebind target). Simulate undici
    // calling the pinned lookup with the same hostname.
    expect(agentInstances).toHaveLength(1);
    const pinnedLookup = agentInstances[0].connect.lookup as (h: string, o: unknown, cb: (e: unknown, addrs: unknown) => void) => void;
    const captured: Array<{ address: string; family: number }> = [];
    pinnedLookup('victim.test', { all: true }, (_e, addrs) => {
      captured.push(...(addrs as Array<{ address: string; family: number }>));
    });
    await new Promise(setImmediate);
    expect(captured).toEqual([{ address: '93.184.216.34', family: 4 }]);
  });

  it('throws SsrfPolicyError BEFORE issuing any fetch when the resolved IP is blocked', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }]);
    await expect(fetchPinned('https://rebind.test/x', { method: 'POST' }, (r) => Promise.resolve(r.status))).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('closes the pinned Agent after the body is consumed', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, text: () => Promise.resolve('hello') });
    const out = await fetchPinned('https://example.com/x', { method: 'GET' }, async (r) => r.text());
    expect(out).toBe('hello');
    expect(agentInstances[0].close).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SVC-SEC-003 / SVC-SEC-080 — redirect handling (svc mirror of runner RUN-SEC-015)
//
// undici's `fetch` (mocked here) lets us hand fetchPinned an arbitrary 3xx with a
// `Location`, which a real loopback socket cannot do while STAYING strict: reaching
// a local server needs the `allowPrivateTargets` carve-out, but that same flag
// would un-block the redirect target (the carve-out is per-request, applied to
// every hop). So the SSRF-block-on-redirect assertion lives HERE (strict, no flag,
// fetch mocked); the real-socket int-spec covers the follow/downgrade/cap mechanics.
// ─────────────────────────────────────────────────────────────────────────────
describe('fetchPinned — redirect handling (SVC-SEC-003/080)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
  });

  it("forces redirect:'manual' at the undici level even when the caller asks for 'follow'", async () => {
    dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    // hop 0: a redirect to the same public host; hop 1: terminal 200.
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'https://victim.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'final' }));
    await fetchPinned('https://victim.test/start', { method: 'GET', redirect: 'follow' }, (r) => r.text());
    // The pinned call NEVER auto-follows — every hop is issued with redirect:'manual'.
    for (const call of fetchMock.mock.calls) {
      const init = (call as [string, { redirect?: string }])[1];
      expect(init.redirect).toBe('manual');
    }
  });

  it('follows a same-host redirect and RE-PINS each hop (fresh Agent + fresh DNS resolution per hop)', async () => {
    dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'https://victim.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'final' }));
    const out = await fetchPinned('https://victim.test/start', { method: 'GET' }, (r) => r.text());
    expect(out).toBe('final');
    // Re-pin: one resolution + one Agent PER hop (not a single Agent reused).
    expect(dns.lookup).toHaveBeenCalledTimes(2);
    expect(agentInstances).toHaveLength(2);
    // Every hop's Agent is closed (redirect hop on follow, terminal hop after consume).
    for (const a of agentInstances) expect(a.close).toHaveBeenCalledTimes(1);
  });

  it('THROWS SsrfPolicyError on a 302 → link-local metadata IP (169.254.169.254) and never fetches the target', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]); // initial host public
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'http://169.254.169.254/latest/meta-data' }));
    await expect(fetchPinned('https://victim.test/x', { method: 'POST', body: 'p' }, (r) => r.text())).rejects.toBeInstanceOf(SsrfPolicyError);
    // Only the FIRST hop was fetched; the metadata hop is a literal IP rejected at
    // re-validation BEFORE any second socket. (This is the redirect-bypass fix.)
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('THROWS SsrfPolicyError on a 302 → RFC-1918 literal (10.0.0.5) and never fetches the target', async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'http://10.0.0.5/secret' }));
    await expect(fetchPinned('https://victim.test/x', { method: 'GET' }, (r) => r.text())).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('THROWS SsrfPolicyError when a redirect Location HOSTNAME resolves to a blocked IP (rebind on redirect)', async () => {
    // First hop's host resolves public; the redirect host resolves to metadata.
    dns.lookup
      .mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]) // victim.test → public
      .mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }]); // evil.test → metadata
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'https://evil.test/imds' }));
    await expect(fetchPinned('https://victim.test/x', { method: 'GET' }, (r) => r.text())).rejects.toBeInstanceOf(SsrfPolicyError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('THROWS RedirectPolicyError once the chain exceeds the max-hops cap', async () => {
    dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    // Always redirect to itself → an unbounded loop, capped at MAX_REDIRECT_HOPS (5).
    fetchMock.mockResolvedValue(mockResp({ status: 302, location: 'https://victim.test/loop' }));
    await expect(fetchPinned('https://victim.test/loop', { method: 'GET' }, (r) => r.text())).rejects.toBeInstanceOf(RedirectPolicyError);
    // Cap = 5 → hops 0..5 each fetched (6 requests), the throw fires at hop 5.
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it('301/302/303 DOWNGRADES POST → GET and drops the body + content-* headers', async () => {
    dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    fetchMock.mockResolvedValueOnce(mockResp({ status: 303, location: 'https://victim.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'ok' }));
    await fetchPinned('https://victim.test/start', { method: 'POST', body: 'payload', headers: { 'Content-Type': 'application/json', 'X-Keep': 'yes' } }, (r) => r.text());
    const hop0 = (fetchMock.mock.calls[0] as [string, { method?: string; body?: unknown }])[1];
    const hop1 = (fetchMock.mock.calls[1] as [string, { method?: string; body?: unknown; headers?: Record<string, string> }])[1];
    // Hop 0 sent the original POST + body.
    expect(hop0.method).toBe('POST');
    expect(hop0.body).toBe('payload');
    // Hop 1 (after 303) is a GET with no body and no content-* header; non-content headers survive.
    expect(hop1.method).toBe('GET');
    expect(hop1.body).toBeUndefined();
    const hop1Headers = new Headers(hop1.headers);
    expect(hop1Headers.has('content-type')).toBe(false);
    expect(hop1Headers.get('x-keep')).toBe('yes');
  });

  it('307/308 PRESERVES method + body across the redirect', async () => {
    dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    fetchMock.mockResolvedValueOnce(mockResp({ status: 307, location: 'https://victim.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'ok' }));
    await fetchPinned('https://victim.test/start', { method: 'POST', body: 'payload', headers: { 'Content-Type': 'text/plain' } }, (r) => r.text());
    const hop1 = (fetchMock.mock.calls[1] as [string, { method?: string; body?: unknown; headers?: Record<string, string> }])[1];
    expect(hop1.method).toBe('POST');
    expect(hop1.body).toBe('payload');
    expect(new Headers(hop1.headers).get('content-type')).toBe('text/plain');
  });

  it("redirect:'error' THROWS RedirectPolicyError on an actual redirect (belt for the webhook processors)", async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'https://victim.test/dest' }));
    await expect(fetchPinned('https://victim.test/x', { method: 'POST', body: 'p', redirect: 'error' }, (r) => r.text())).rejects.toBeInstanceOf(RedirectPolicyError);
    // Never followed — exactly one fetch.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("redirect:'manual' hands the 3xx to consume WITHOUT following (OAuth token-mint / Ollama-probe callers)", async () => {
    dns.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }]);
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'https://victim.test/dest' }));
    const status = await fetchPinned('https://victim.test/x', { redirect: 'manual' }, (r) => Promise.resolve(r.status));
    expect(status).toBe(302);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // The single hop's Agent is still closed after consume.
    expect(agentInstances[0].close).toHaveBeenCalledTimes(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F1 — credential-bearing headers must NOT cross an ORIGIN boundary on a redirect
// (WHATWG fetch + curl). `Authorization` / `Cookie` / `Proxy-Authorization` are
// stripped when the redirect target's origin (scheme+host+port) differs from the
// current hop's — for EVERY status, INCLUDING 307/308 which otherwise preserve all
// headers. Same-origin redirects keep them. fetch is mocked so we can inspect the
// exact headers handed to the SECOND hop.
// ─────────────────────────────────────────────────────────────────────────────
describe('fetchPinned — credential stripping on cross-origin redirect (F1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
    // Every hostname resolves to the same PUBLIC IP so both origins validate.
    dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  });

  it('STRIPS Authorization/Cookie/Proxy-Authorization on a 302 to a DIFFERENT origin', async () => {
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'https://other.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'ok' }));
    await fetchPinned('https://victim.test/start', { method: 'GET', headers: { Authorization: 'Bearer sekret', Cookie: 'sid=abc', 'Proxy-Authorization': 'Basic xyz', 'X-Keep': 'yes' } }, (r) => r.text());
    const hop1 = (fetchMock.mock.calls[1] as [string, { headers?: HeadersInit }])[1];
    const h = new Headers(hop1.headers);
    expect(h.has('authorization')).toBe(false);
    expect(h.has('cookie')).toBe(false);
    expect(h.has('proxy-authorization')).toBe(false);
    // Non-credential headers still cross the origin boundary.
    expect(h.get('x-keep')).toBe('yes');
  });

  it('STRIPS credentials on a 307 to a DIFFERENT origin (even though 307 preserves method + body)', async () => {
    fetchMock.mockResolvedValueOnce(mockResp({ status: 307, location: 'https://other.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'ok' }));
    await fetchPinned('https://victim.test/start', { method: 'POST', body: 'payload', headers: { Authorization: 'Bearer sekret', Cookie: 'sid=abc', 'Content-Type': 'text/plain' } }, (r) => r.text());
    const hop1 = (fetchMock.mock.calls[1] as [string, { method?: string; body?: unknown; headers?: HeadersInit }])[1];
    // 307 semantics — method + body preserved...
    expect(hop1.method).toBe('POST');
    expect(hop1.body).toBe('payload');
    // ...but credential headers did NOT cross the origin boundary.
    const h = new Headers(hop1.headers);
    expect(h.has('authorization')).toBe(false);
    expect(h.has('cookie')).toBe(false);
    // A non-credential (content) header IS still forwarded on 307.
    expect(h.get('content-type')).toBe('text/plain');
  });

  it('KEEPS credentials on a SAME-origin 302 redirect', async () => {
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'https://victim.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'ok' }));
    await fetchPinned('https://victim.test/start', { method: 'GET', headers: { Authorization: 'Bearer sekret', Cookie: 'sid=abc' } }, (r) => r.text());
    const h = new Headers((fetchMock.mock.calls[1] as [string, { headers?: HeadersInit }])[1].headers);
    expect(h.get('authorization')).toBe('Bearer sekret');
    expect(h.get('cookie')).toBe('sid=abc');
  });

  it('KEEPS credentials on a SAME-origin 307 redirect', async () => {
    fetchMock.mockResolvedValueOnce(mockResp({ status: 307, location: 'https://victim.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'ok' }));
    await fetchPinned('https://victim.test/start', { method: 'POST', body: 'payload', headers: { Authorization: 'Bearer sekret' } }, (r) => r.text());
    expect(new Headers((fetchMock.mock.calls[1] as [string, { headers?: HeadersInit }])[1].headers).get('authorization')).toBe('Bearer sekret');
  });

  it('treats a scheme change (https→http) on the SAME host+path as cross-origin and strips credentials', async () => {
    fetchMock.mockResolvedValueOnce(mockResp({ status: 302, location: 'http://victim.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'ok' }));
    await fetchPinned('https://victim.test/start', { method: 'GET', headers: { Authorization: 'Bearer sekret' } }, (r) => r.text());
    expect(new Headers((fetchMock.mock.calls[1] as [string, { headers?: HeadersInit }])[1].headers).has('authorization')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F2 — a one-shot streaming request body cannot survive a 307/308 (which must
// preserve method + body). The stream was already consumed by hop N, so re-sending
// the same reference to hop N+1 would fail opaquely; we reject with a clear
// RedirectPolicyError instead of buffering (which would defeat streaming + risk
// unbounded memory). Re-sendable bodies (string/Buffer/…) still follow.
// ─────────────────────────────────────────────────────────────────────────────
describe('fetchPinned — one-shot stream body on 307/308 (F2)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
    dns.lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  });

  it('THROWS RedirectPolicyError when a 307 would re-send a ReadableStream body', async () => {
    fetchMock.mockResolvedValueOnce(mockResp({ status: 307, location: 'https://victim.test/dest' }));
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk'));
        controller.close();
      },
    });
    let thrownErr: unknown;
    try {
      await fetchPinned('https://victim.test/start', { method: 'POST', body: streamBody, headers: { 'Content-Type': 'application/octet-stream' } }, (r) => r.text());
    } catch (err) {
      thrownErr = err;
    }
    expect(thrownErr).toBeInstanceOf(RedirectPolicyError);
    expect((thrownErr as Error).message).toMatch(/streaming request body cannot survive/i);
    // Only hop 0 was fetched — the second hop is never attempted.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('THROWS RedirectPolicyError when a 308 would re-send a ReadableStream body', async () => {
    fetchMock.mockResolvedValueOnce(mockResp({ status: 308, location: 'https://victim.test/dest' }));
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    await expect(fetchPinned('https://victim.test/start', { method: 'PUT', body: streamBody }, (r) => r.text())).rejects.toBeInstanceOf(RedirectPolicyError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still FOLLOWS a 307 when the body is a plain string (re-sendable)', async () => {
    fetchMock.mockResolvedValueOnce(mockResp({ status: 307, location: 'https://victim.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'ok' }));
    const out = await fetchPinned('https://victim.test/start', { method: 'POST', body: 'payload' }, (r) => r.text());
    expect(out).toBe('ok');
    const hop1 = (fetchMock.mock.calls[1] as [string, { method?: string; body?: unknown }])[1];
    expect(hop1.method).toBe('POST');
    expect(hop1.body).toBe('payload');
  });

  it('does NOT reject a stream body on a 303 (the body is dropped on the GET downgrade anyway)', async () => {
    fetchMock.mockResolvedValueOnce(mockResp({ status: 303, location: 'https://victim.test/dest' })).mockResolvedValueOnce(mockResp({ status: 200, body: 'ok' }));
    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
    const out = await fetchPinned('https://victim.test/start', { method: 'POST', body: streamBody }, (r) => r.text());
    expect(out).toBe('ok');
    const hop1 = (fetchMock.mock.calls[1] as [string, { method?: string; body?: unknown }])[1];
    expect(hop1.method).toBe('GET');
    expect(hop1.body).toBeUndefined();
  });
});
