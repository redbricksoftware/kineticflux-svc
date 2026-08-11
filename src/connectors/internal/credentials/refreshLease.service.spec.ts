import type { Redis } from 'ioredis';
import { ConnectorRefreshLeaseService } from './refreshLease.service.js';
import { CONNECTOR_REFRESH_LEASE_KEY_PREFIX, CONNECTOR_REFRESH_LEASE_TTL_MS, CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS, CONNECTOR_TOKEN_MINT_TIMEOUT_MS, assertLeaseOrderingInvariant, connectorRefreshLeaseKey } from './refreshLease.constants.js';

const INSTANCE_ID = '11111111-2222-3333-4444-555555555555';

/**
 * In-memory Redis with real `SET NX PX` and `EVAL`-of-the-release-script
 * semantics, including TTL expiry. Shared by two service instances in the
 * contention tests, exactly as one Redis is shared across svc replicas.
 */
function makeRedis(): { redis: Redis; keys: Map<string, { value: string; expiresAt: number }>; expireAll: () => void } {
  const keys = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string): { value: string; expiresAt: number } | undefined => {
    const entry = keys.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      keys.delete(key);
      return undefined;
    }
    return entry;
  };

  const redis = {
    set: jest.fn((key: string, value: string, _px: string, ttlMs: number, _nx: string): Promise<'OK' | null> => {
      if (live(key)) return Promise.resolve(null);
      keys.set(key, { value, expiresAt: Date.now() + ttlMs });
      return Promise.resolve('OK');
    }),
    // Only the release script is ever eval'd here; model it directly.
    eval: jest.fn((_script: string, _numKeys: number, key: string, token: string): Promise<number> => {
      const entry = live(key);
      if (entry?.value === token) {
        keys.delete(key);
        return Promise.resolve(1);
      }
      return Promise.resolve(0);
    }),
  };

  return { redis: redis as unknown as Redis, keys, expireAll: () => keys.clear() };
}

describe('connectorRefreshLeaseKey', () => {
  it('is keyed on the connector instance — the row whose SecretRef is contended', () => {
    expect(connectorRefreshLeaseKey('a')).not.toBe(connectorRefreshLeaseKey('b'));
    expect(connectorRefreshLeaseKey('a').startsWith(CONNECTOR_REFRESH_LEASE_KEY_PREFIX)).toBe(true);
  });
});

describe('ConnectorRefreshLeaseService', () => {
  it('always runs the work and returns its value', async () => {
    const { redis } = makeRedis();
    await expect(new ConnectorRefreshLeaseService(redis).runExclusive(INSTANCE_ID, () => Promise.resolve('creds'))).resolves.toBe('creds');
  });

  it('takes the lease with SET NX PX and releases it afterwards', async () => {
    const { redis, keys } = makeRedis();
    const svc = new ConnectorRefreshLeaseService(redis);

    await svc.runExclusive(INSTANCE_ID, () => Promise.resolve(null));

    const [key, , px, ttlMs, nx] = (redis.set as unknown as jest.Mock).mock.calls[0] as [string, string, string, number, string];
    expect(key).toBe(connectorRefreshLeaseKey(INSTANCE_ID));
    expect(px).toBe('PX');
    expect(ttlMs).toBe(CONNECTOR_REFRESH_LEASE_TTL_MS);
    expect(nx).toBe('NX');
    expect(keys.size).toBe(0);
  });

  it('SERIALISES two concurrent resolves of the same instance — the second starts only after the first finishes', async () => {
    // The whole point: the loser must not read the SecretRef while the winner
    // is mid-rotation, because that is how one refresh token gets spent twice.
    const { redis } = makeRedis();
    const svc = new ConnectorRefreshLeaseService(redis);
    const events: string[] = [];
    let releaseFirst!: () => void;
    const firstParked = new Promise<void>((r) => (releaseFirst = r));

    const first = svc.runExclusive(INSTANCE_ID, async () => {
      events.push('first:start');
      await firstParked;
      events.push('first:end');
    });
    // Let the first acquire before the second attempts.
    await Promise.resolve();
    const second = svc.runExclusive(INSTANCE_ID, () => {
      events.push('second:start');
      return Promise.resolve();
    });

    releaseFirst();
    await Promise.all([first, second]);

    expect(events).toEqual(['first:start', 'first:end', 'second:start']);
  });

  it('does NOT serialise resolves of DIFFERENT instances', async () => {
    const { redis } = makeRedis();
    const svc = new ConnectorRefreshLeaseService(redis);
    const events: string[] = [];
    let releaseA!: () => void;
    const parked = new Promise<void>((r) => (releaseA = r));

    const a = svc.runExclusive('instance-a', async () => {
      events.push('a:start');
      await parked;
    });
    await Promise.resolve();
    const b = svc.runExclusive('instance-b', () => {
      events.push('b:start');
      return Promise.resolve();
    });
    await b;

    expect(events).toEqual(['a:start', 'b:start']);
    releaseA();
    await a;
  });

  it('a crashed lease-holder does not block the next resolve — the lease expires on its own', async () => {
    // A pod SIGKILLed mid-refresh never runs its release path, so expiry is the
    // self-healing mechanism (same as the OAuth state nonce).
    const { redis, keys, expireAll } = makeRedis();
    const svc = new ConnectorRefreshLeaseService(redis);

    await svc.runExclusive(INSTANCE_ID, () => Promise.reject(new Error('pod died'))).catch(() => undefined);
    // Simulate the holder having died BEFORE releasing: re-take the key by hand.
    keys.set(connectorRefreshLeaseKey(INSTANCE_ID), { value: 'dead-holder-token', expiresAt: Date.now() + CONNECTOR_REFRESH_LEASE_TTL_MS });
    expireAll();

    const ran = jest.fn().mockResolvedValue('creds');
    await expect(svc.runExclusive(INSTANCE_ID, ran)).resolves.toBe('creds');
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('releases the lease even when the work throws', async () => {
    const { redis, keys } = makeRedis();
    const svc = new ConnectorRefreshLeaseService(redis);

    await expect(svc.runExclusive(INSTANCE_ID, () => Promise.reject(new Error('vault down')))).rejects.toThrow('vault down');
    expect(keys.size).toBe(0);
  });

  it('a holder whose work overran its TTL does not delete the SUCCESSOR’s lease', async () => {
    // Release compares a fencing token first. A bare DEL here would drop a lease
    // someone else owns and let a third resolve in beside them — reintroducing
    // the concurrent refresh this service exists to prevent.
    const { redis, keys } = makeRedis();
    const svc = new ConnectorRefreshLeaseService(redis);
    const key = connectorRefreshLeaseKey(INSTANCE_ID);

    await svc.runExclusive(INSTANCE_ID, () => {
      // Our lease expires and a successor takes it while we are still working.
      keys.set(key, { value: 'successor-token', expiresAt: Date.now() + CONNECTOR_REFRESH_LEASE_TTL_MS });
      return Promise.resolve();
    });

    expect(keys.get(key)?.value).toBe('successor-token');
  });

  it('DEGRADES to lock-free (never fails the resolve) when Redis is unreachable', async () => {
    // Credential resolution is on the run critical path. Failing closed would
    // turn a Redis blip into every connector-using run failing, to prevent a
    // race whose worst case is one run reporting "re-authorize".
    const evalFn = jest.fn();
    const redis = { set: jest.fn().mockRejectedValue(new Error('ECONNREFUSED')), eval: evalFn } as unknown as Redis;
    const ran = jest.fn().mockResolvedValue('creds');

    await expect(new ConnectorRefreshLeaseService(redis).runExclusive(INSTANCE_ID, ran)).resolves.toBe('creds');
    expect(ran).toHaveBeenCalledTimes(1);
    // Nothing to release — we never held it.
    expect(evalFn).not.toHaveBeenCalled();
  });

  it('proceeds lock-free when a holder outlasts the wait budget, rather than stalling the run', async () => {
    jest.useFakeTimers();
    try {
      const { redis, keys } = makeRedis();
      // A lease held by someone else for far longer than the budget.
      keys.set(connectorRefreshLeaseKey(INSTANCE_ID), { value: 'other', expiresAt: Date.now() + 10 * 60_000 });
      const ran = jest.fn().mockResolvedValue('creds');

      const pending = new ConnectorRefreshLeaseService(redis).runExclusive(INSTANCE_ID, ran);
      await jest.advanceTimersByTimeAsync(CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS + 5_000);

      await expect(pending).resolves.toBe('creds');
      expect(ran).toHaveBeenCalledTimes(1);
      // The other holder's lease is untouched.
      expect(keys.get(connectorRefreshLeaseKey(INSTANCE_ID))?.value).toBe('other');
    } finally {
      jest.useRealTimers();
    }
  });
});

/**
 * The ordering invariant `WAIT_BUDGET > LEASE_TTL > TOKEN_MINT_TIMEOUT`.
 *
 * The first cut of these constants inverted BOTH inequalities (TTL 15s, budget
 * 12s, against a 30s mint timeout), which is why this block exists: each
 * constant is independently env-overridable, so editing one in isolation is the
 * obvious way to reintroduce the bug, and nothing else would notice.
 */
describe('refresh-lease ordering invariant', () => {
  it('holds for the values that actually ship', () => {
    expect(CONNECTOR_REFRESH_LEASE_TTL_MS).toBeGreaterThan(CONNECTOR_TOKEN_MINT_TIMEOUT_MS);
    expect(CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS).toBeGreaterThan(CONNECTOR_REFRESH_LEASE_TTL_MS);
  });

  it('anchors the mint timeout at the value every vendor token service aborts on', () => {
    // Pinned literally: this constant is the ceiling across ALL vendors, and the
    // whole invariant is measured against it. If a vendor's AbortSignal.timeout
    // is ever raised past this, THIS is the constant that must move first.
    expect(CONNECTOR_TOKEN_MINT_TIMEOUT_MS).toBe(30_000);
  });

  it('REJECTS a lease that would expire under a still-running token mint', () => {
    // The shipped-then-caught bug: a slow-but-not-failing IdP keeps the holder
    // inside work() past the TTL, the next resolve acquires, and both refresh.
    expect(() => assertLeaseOrderingInvariant(30_000, 15_000, 40_000)).toThrow(/must be GREATER than CONNECTOR_TOKEN_MINT_TIMEOUT_MS/);
    // Equal is not good enough either — the mint is not the whole materialise.
    expect(() => assertLeaseOrderingInvariant(30_000, 30_000, 40_000)).toThrow(/must be GREATER than CONNECTOR_TOKEN_MINT_TIMEOUT_MS/);
  });

  it('REJECTS a wait budget that gives up before a crashed holder’s lease expires', () => {
    expect(() => assertLeaseOrderingInvariant(30_000, 35_000, 12_000)).toThrow(/must be GREATER than CONNECTOR_REFRESH_LEASE_TTL_MS/);
    expect(() => assertLeaseOrderingInvariant(30_000, 35_000, 35_000)).toThrow(/must be GREATER than CONNECTOR_REFRESH_LEASE_TTL_MS/);
  });

  it('accepts a correctly ordered triple', () => {
    expect(() => assertLeaseOrderingInvariant(30_000, 35_000, 40_000)).not.toThrow();
  });

  it('leaves a waiter still waiting when a crashed holder’s lease expires', () => {
    // The behavioural consequence of budget > TTL, stated as a margin rather
    // than a re-assertion: a waiter has real time left after the expiry.
    expect(CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS - CONNECTOR_REFRESH_LEASE_TTL_MS).toBeGreaterThanOrEqual(1_000);
  });
});
