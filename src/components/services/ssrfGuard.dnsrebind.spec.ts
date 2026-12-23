/**
 * DNS-rebinding / TOCTOU test for ssrfFetch (svc-10-F1).
 *
 * This suite MUST live in a separate file from ssrfGuard.spec.ts because
 * jest.unstable_mockModule must be called before any import of the module
 * under test, and the ESM mock interception is file-scoped.
 *
 * The attack scenario:
 *   1. `ssrfFetch` resolves `rebind.attacker.test` → 8.8.8.8 (public) — passes guard.
 *   2. The attacker flips the short-TTL A record to 169.254.169.254 (cloud metadata).
 *   3. The un-patched code calls `fetchImpl(originalUrl)`, which performs its OWN
 *      DNS resolution and dials the PRIVATE IP, bypassing the guard.
 *
 * After the fix the connection must be PINNED to the validated IP via an undici
 * Agent with a custom `connect.lookup` — undici never re-resolves the hostname.
 */

import { jest as jestEsm } from '@jest/globals';

// ── 1. Mock node:dns/promises ────────────────────────────────────────────────
const dns = { lookup: jest.fn() };
jestEsm.unstable_mockModule('node:dns/promises', () => ({ lookup: dns.lookup, default: { lookup: dns.lookup } }));

// ── 2. Mock undici so we can inspect the Agent's pinned connect.lookup ───────
const agentInstances: Array<{ connect: { lookup: unknown }; close: jest.Mock }> = [];
class FakeAgent {
  connect: { lookup: unknown };
  close = jest.fn(() => Promise.resolve(undefined));
  constructor(opts: { connect: { lookup: unknown } }) {
    this.connect = opts.connect;
    agentInstances.push(this);
  }
}
// ssrfGuard's production path (A) now fetches via undici's OWN `fetch` (pinnedFetch,
// version-matched to the package Agent), NOT globalThis.fetch — global.fetch is
// incompatible with an undici@8 Agent on Node 24/25. So the undici mock must export
// `fetch`, and the GREEN tests below assert on THIS mock, not global.fetch. Declared
// before the dynamic import so the factory doesn't hit the TDZ.
const undiciFetchMock = jest.fn();
jestEsm.unstable_mockModule('undici', () => ({ Agent: FakeAgent, fetch: undiciFetchMock, default: { Agent: FakeAgent, fetch: undiciFetchMock } }));

// Dynamic import AFTER mocks are registered (ESM requirement).
const { ssrfFetch, BlockedIpError } = await import('./ssrfGuard.js');

// ── Helpers ──────────────────────────────────────────────────────────────────

const PUBLIC_IP = '8.8.8.8'; // public unicast (Google DNS), not in any blocked range
const METADATA_IP = '169.254.169.254'; // AWS/GCP instance metadata — always blocked

// ── Tests ────────────────────────────────────────────────────────────────────

describe('ssrfFetch — DNS-rebinding TOCTOU (svc-10-F1)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    agentInstances.length = 0;
    // Fresh 200 Response per test (body is single-read); the production path (A)
    // fetches via this undici mock.
    undiciFetchMock.mockResolvedValue(new Response('ok', { status: 200 }));
  });

  it('test-injection path (fetchImpl supplied) bypasses undici Agent — no dispatcher needed because mock controls the connection', async () => {
    /**
     * When `fetchImpl` is supplied by the caller (test-injection path B), the mock
     * controls the connection and there is no real DNS resolution to exploit.
     * In this case ssrfFetch intentionally does NOT attach a pinned Agent — the
     * mock IS the connection. The guard still validates the IP returned by `resolveFn`.
     *
     * This is correct behaviour after the fix (not a regression). The DNS-rebinding
     * TOCTOU only exists on the production path (no fetchImpl) where undici would
     * otherwise perform a second DNS resolution — that path IS pinned (see GREEN test
     * below). This test documents the intended split between paths A and B.
     */

    // Guard lookup (resolveFn path B): returns public IP (guard passes).
    const guardLookup = jest.fn().mockResolvedValueOnce(PUBLIC_IP);

    // A fetch mock that records the init object it received.
    const capturedInits: Array<RequestInit & { dispatcher?: unknown }> = [];
    const spyFetch = jest.fn().mockImplementation((_url: string, init: RequestInit & { dispatcher?: unknown }) => {
      capturedInits.push(init ?? {});
      return Promise.resolve(new Response('ok', { status: 200 }));
    });

    await ssrfFetch('https://rebind.attacker.test/data', {
      allowedHosts: ['rebind.attacker.test'],
      fetchImpl: spyFetch,
      resolveFn: guardLookup,
    });

    // The guard resolved once (public IP, passes).
    expect(guardLookup).toHaveBeenCalledTimes(1);
    // fetchImpl WAS called (guard passed).
    expect(spyFetch).toHaveBeenCalledTimes(1);

    // Path B: no undici Agent — the injected mock IS the connection.
    // The production path (A, no fetchImpl) attaches a pinned Agent (see GREEN test).
    expect(capturedInits[0].dispatcher).toBeUndefined();
  });

  it('GREEN (with fix): connection is pinned to validated IP — undici never re-resolves', async () => {
    /**
     * After the fix, ssrfFetch must pin the connection to the validated IP by
     * passing an undici Agent as `dispatcher` on the RequestInit (same technique
     * as fetchPinned). The Agent's `connect.lookup` callback MUST return only the
     * pre-validated address regardless of what the system resolver would now say.
     *
     * We verify:
     *   (a) dns.lookup (the production path, not resolveFn) is called EXACTLY ONCE.
     *   (b) fetch is called with a `dispatcher` present on its init object.
     *   (c) The pinned Agent's connect.lookup returns the validated address
     *       regardless of the current DNS state (rebind has already flipped).
     *   (d) BlockedIpError is thrown before fetch is called when the resolved
     *       IP is private — even on the pinned path.
     */

    // Production DNS lookup returns public IP (no resolveFn injection — uses real dns mock).
    dns.lookup.mockResolvedValueOnce([{ address: PUBLIC_IP, family: 4 }]);

    // Call WITHOUT fetchImpl — forces the production undici path.
    await ssrfFetch('https://rebind.attacker.test/data', {
      allowedHosts: ['rebind.attacker.test'],
      // No fetchImpl → production path, must use undici Agent + undici fetch
    });

    // (a) DNS resolved exactly once — no second resolution window.
    expect(dns.lookup).toHaveBeenCalledTimes(1);

    // (b) undici fetch received a dispatcher.
    expect(undiciFetchMock).toHaveBeenCalledTimes(1);
    const [, init] = undiciFetchMock.mock.calls[0] as [string, RequestInit & { dispatcher?: unknown }];
    expect(init.dispatcher).toBeDefined();

    // (c) The pinned Agent's connect.lookup returns only the validated IP —
    //     the rebind flip to METADATA_IP has no effect.
    expect(agentInstances).toHaveLength(1);
    const pinnedLookup = agentInstances[0].connect.lookup as (hostname: string, options: unknown, cb: (err: unknown, addrs: Array<{ address: string; family: number }>) => void) => void;
    const returnedAddrs: Array<{ address: string; family: number }> = [];
    pinnedLookup('rebind.attacker.test', { all: true }, (_err, addrs) => {
      returnedAddrs.push(...addrs);
    });
    await new Promise(setImmediate);
    expect(returnedAddrs).toEqual([{ address: PUBLIC_IP, family: 4 }]);
    // The rebind target MUST NOT appear in the pinned addresses.
    expect(returnedAddrs.some((a) => a.address === METADATA_IP)).toBe(false);
  });

  it('GREEN: throws BlockedIpError (not a fetch) when resolved IP is private — pinned path still enforces denylist', async () => {
    // DNS returns a private IP — must be blocked before any fetch is issued.
    dns.lookup.mockResolvedValueOnce([{ address: '10.0.0.5', family: 4 }]);

    await expect(
      ssrfFetch('https://internal.company.test/api', {
        allowedHosts: ['internal.company.test'],
        // No fetchImpl — production path
      }),
    ).rejects.toBeInstanceOf(BlockedIpError);

    // No fetch must have been issued.
    expect(undiciFetchMock).not.toHaveBeenCalled();
  });
});
