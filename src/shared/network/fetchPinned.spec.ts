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

const { fetchPinned, resolveAndValidatePinnedTarget, SsrfPolicyError } = await import('./fetchPinned.js');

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
