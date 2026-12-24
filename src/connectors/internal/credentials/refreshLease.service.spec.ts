import { ServiceUnavailableException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { ConnectorRefreshLeaseService } from './refreshLease.service.js';
import {
  CONNECTOR_REFRESH_LEASE_EDIT_MARK_MS,
  CONNECTOR_REFRESH_LEASE_KEY_PREFIX,
  CONNECTOR_REFRESH_LEASE_TTL_MS,
  CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS,
  CONNECTOR_TOKEN_MINT_TIMEOUT_MS,
  SMALLEST_CLIENT_TIMEOUT_MS,
  assertLeaseOrderingInvariant,
  connectorRefreshLeaseKey,
} from './refreshLease.constants.js';

const SECRET_REF_ID = '11111111-2222-3333-4444-555555555555';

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
    get: jest.fn((key: string): Promise<string | null> => Promise.resolve(live(key)?.value ?? null)),
    set: jest.fn((key: string, value: string, _px: string, ttlMs: number, _nx: string): Promise<'OK' | null> => {
      if (live(key)) return Promise.resolve(null);
      keys.set(key, { value, expiresAt: Date.now() + ttlMs });
      return Promise.resolve('OK');
    }),
    // The scripts, modelled directly; refreshLease.service.int-spec.ts has them on a real Redis.
    eval: jest.fn(async (script: string, numKeys: number, key: string, ...rest: Array<string | number>): Promise<number> => {
      if (numKeys === 2) {
        const [editKey, holder, leaseMs, markMs] = rest as [string, string, number, number | ''];
        if (markMs !== '') keys.set(editKey, { value: '1', expiresAt: Date.now() + markMs });
        else if (live(editKey)) return 0;
        if ((await redis.set(key, holder, 'PX', leaseMs, 'NX')) !== 'OK') return 0;
        keys.delete(editKey);
        return 1;
      }
      const [token, ttlMs] = rest as [string, number | undefined];
      const entry = live(key);
      if (entry?.value === token) {
        if (script.includes('PEXPIRE')) {
          entry.expiresAt = Date.now() + ttlMs!;
          return 1;
        }
        keys.delete(key);
        return 1;
      }
      return 0;
    }),
  };

  return { redis: redis as unknown as Redis, keys, expireAll: () => keys.clear() };
}

describe('connectorRefreshLeaseKey', () => {
  it('is keyed on the SecretRef, the thing that is contended', () => {
    expect(connectorRefreshLeaseKey('a')).not.toBe(connectorRefreshLeaseKey('b'));
    expect(connectorRefreshLeaseKey('a').startsWith(CONNECTOR_REFRESH_LEASE_KEY_PREFIX)).toBe(true);
  });
});

describe('ConnectorRefreshLeaseService', () => {
  it('always runs the work and returns its value', async () => {
    const { redis } = makeRedis();
    await expect(new ConnectorRefreshLeaseService(redis).runExclusive(SECRET_REF_ID, () => Promise.resolve('creds'))).resolves.toBe('creds');
  });

  it('takes the lease with SET NX PX and releases it afterwards', async () => {
    const { redis, keys } = makeRedis();
    const svc = new ConnectorRefreshLeaseService(redis);

    await svc.runExclusive(SECRET_REF_ID, () => Promise.resolve(null));

    const [key, , px, ttlMs, nx] = (redis.set as unknown as jest.Mock).mock.calls[0] as [string, string, string, number, string];
    expect(key).toBe(connectorRefreshLeaseKey(SECRET_REF_ID));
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

    const first = svc.runExclusive(SECRET_REF_ID, async () => {
      events.push('first:start');
      await firstParked;
      events.push('first:end');
    });
    // Let the first acquire before the second attempts.
    await Promise.resolve();
    const second = svc.runExclusive(SECRET_REF_ID, () => {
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

    await svc.runExclusive(SECRET_REF_ID, () => Promise.reject(new Error('pod died'))).catch(() => undefined);
    // Simulate the holder having died BEFORE releasing: re-take the key by hand.
    keys.set(connectorRefreshLeaseKey(SECRET_REF_ID), { value: 'dead-holder-token', expiresAt: Date.now() + CONNECTOR_REFRESH_LEASE_TTL_MS });
    expireAll();

    const ran = jest.fn().mockResolvedValue('creds');
    await expect(svc.runExclusive(SECRET_REF_ID, ran)).resolves.toBe('creds');
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('a run after a crash waits for at most 10 seconds', async () => {
    jest.useFakeTimers();
    try {
      const { redis, keys } = makeRedis();
      keys.set(connectorRefreshLeaseKey(SECRET_REF_ID), { value: 'dead-holder-token', expiresAt: Date.now() + CONNECTOR_REFRESH_LEASE_TTL_MS });
      const ran = jest.fn().mockResolvedValue('creds');
      const pending = new ConnectorRefreshLeaseService(redis).runExclusive(SECRET_REF_ID, ran);
      await jest.advanceTimersByTimeAsync(10_000);
      expect(ran).toHaveBeenCalledTimes(1);
      await pending;
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps the lease for as long as a token mint may take', async () => {
    jest.useFakeTimers();
    try {
      const { redis, keys } = makeRedis();
      const svc = new ConnectorRefreshLeaseService(redis);
      const order: string[] = [];
      const first = svc.runExclusive(SECRET_REF_ID, async () => {
        await new Promise((r) => setTimeout(r, CONNECTOR_TOKEN_MINT_TIMEOUT_MS));
        order.push('first done');
      });
      await jest.advanceTimersByTimeAsync(CONNECTOR_TOKEN_MINT_TIMEOUT_MS - 1_000);
      const second = svc.runExclusive(SECRET_REF_ID, () => Promise.resolve(void order.push('second starts')));
      await jest.advanceTimersByTimeAsync(2_000);
      await Promise.all([first, second]);
      expect(order).toEqual(['first done', 'second starts']);
      expect(keys.size).toBe(0);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('releases the lease even when the work throws', async () => {
    const { redis, keys } = makeRedis();
    const svc = new ConnectorRefreshLeaseService(redis);

    await expect(svc.runExclusive(SECRET_REF_ID, () => Promise.reject(new Error('vault down')))).rejects.toThrow('vault down');
    expect(keys.size).toBe(0);
  });

  it('a holder whose work overran its TTL does not delete the SUCCESSOR’s lease', async () => {
    // Release compares a fencing token first. A bare DEL here would drop a lease
    // someone else owns and let a third resolve in beside them — reintroducing
    // the concurrent refresh this service exists to prevent.
    const { redis, keys } = makeRedis();
    const svc = new ConnectorRefreshLeaseService(redis);
    const key = connectorRefreshLeaseKey(SECRET_REF_ID);

    await svc.runExclusive(SECRET_REF_ID, () => {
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
    const evalFn = jest.fn().mockResolvedValue(0).mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const redis = { eval: evalFn } as unknown as Redis;
    const ran = jest.fn().mockResolvedValue('creds');

    await expect(new ConnectorRefreshLeaseService(redis).runExclusive(SECRET_REF_ID, ran)).resolves.toBe('creds');
    expect(ran).toHaveBeenCalledTimes(1);
  });

  it('a lease whose SET was carried out although its answer got lost is given back (svc-030-04)', async () => {
    const { redis, keys } = makeRedis();
    const set = redis.set as unknown as jest.Mock;
    const really = set.getMockImplementation()!;
    set.mockImplementationOnce(async (...args: unknown[]) => {
      await (really as (...a: unknown[]) => Promise<unknown>)(...args);
      throw new Error('Command timed out');
    });
    const svc = new ConnectorRefreshLeaseService(redis);
    await expect(svc.runExclusive(SECRET_REF_ID, () => Promise.resolve('creds'))).resolves.toBe('creds');
    expect(keys.size).toBe(0);
  });

  it('a run that waits for a slow holder is told to try again before it hangs up, and never renews beside it (svc-030-01)', async () => {
    jest.useFakeTimers();
    try {
      const { redis, keys } = makeRedis();
      // A lease held by someone else for far longer than the budget.
      keys.set(connectorRefreshLeaseKey(SECRET_REF_ID), { value: 'other', expiresAt: Date.now() + 10 * 60_000 });
      const ran = jest.fn().mockResolvedValue('creds');

      const pending = new ConnectorRefreshLeaseService(redis).runExclusive(SECRET_REF_ID, ran).catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(SMALLEST_CLIENT_TIMEOUT_MS - 1_000);

      expect(await Promise.race([pending, Promise.resolve('still waiting')])).toBeInstanceOf(ServiceUnavailableException);
      expect(ran).not.toHaveBeenCalled();
      // The other holder's lease is untouched.
      expect(keys.get(connectorRefreshLeaseKey(SECRET_REF_ID))?.value).toBe('other');
    } finally {
      jest.useRealTimers();
    }
  });

  describe('an edit while a vendor hangs and runs keep coming (svc-1016-05)', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    const hangs = (ms: number) => () => new Promise<void>((resolve) => setTimeout(resolve, ms));

    it('gets through as soon as the one that hangs is done', async () => {
      const { redis } = makeRedis();
      const svc = new ConnectorRefreshLeaseService(redis);
      let runs = 0;
      const startRun = () =>
        void svc
          .runExclusive(SECRET_REF_ID, () => {
            runs++;
            return hangs(CONNECTOR_TOKEN_MINT_TIMEOUT_MS)();
          })
          .catch(() => undefined);
      startRun();
      await jest.advanceTimersByTimeAsync(10);
      const saved = jest.fn().mockResolvedValue('saved');
      const edit = svc.runEdit(SECRET_REF_ID, saved).catch((err: unknown) => err);
      for (let ms = 0; ms < CONNECTOR_TOKEN_MINT_TIMEOUT_MS + 1_000; ms += 50) {
        startRun();
        await jest.advanceTimersByTimeAsync(50);
      }
      expect(await Promise.race([edit, Promise.resolve('still waiting')])).toBe('saved');
      // The runs go on after it.
      expect(saved).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(runs).toBe(2);
      await jest.advanceTimersByTimeAsync(20 * 60_000);
    });

    it('waits until a holder that hangs for good has lost the lease', async () => {
      const { redis } = makeRedis();
      const svc = new ConnectorRefreshLeaseService(redis);
      void svc.runExclusive(SECRET_REF_ID, () => new Promise(() => undefined));
      await jest.advanceTimersByTimeAsync(10);
      const edit = svc.runEdit(SECRET_REF_ID, () => Promise.resolve('saved')).catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(50_000);
      expect(await Promise.race([edit, Promise.resolve('still waiting')])).toBe('saved');
    });

    it('that was given up holds up no run for longer than two seconds', async () => {
      const { redis, keys } = makeRedis();
      keys.set(`${connectorRefreshLeaseKey(SECRET_REF_ID)}:edit`, { value: '1', expiresAt: Date.now() + CONNECTOR_REFRESH_LEASE_EDIT_MARK_MS });
      const run = new ConnectorRefreshLeaseService(redis).runExclusive(SECRET_REF_ID, () => Promise.resolve('creds'));
      await jest.advanceTimersByTimeAsync(2_500);
      expect(await Promise.race([run, Promise.resolve('still waiting')])).toBe('creds');
    });
  });

  it('a run whose time is up looks once more, for a token that nobody released the lease for (svc-1015-03)', async () => {
    jest.useFakeTimers();
    try {
      const { redis, keys } = makeRedis();
      keys.set(connectorRefreshLeaseKey(SECRET_REF_ID), { value: 'other', expiresAt: Date.now() + 10 * 60_000 });
      const pending = new ConnectorRefreshLeaseService(redis)
        .runExclusive(
          SECRET_REF_ID,
          () => Promise.resolve('renewed'),
          () => Promise.resolve('found'),
        )
        .catch((err: unknown) => err);
      await jest.advanceTimersByTimeAsync(SMALLEST_CLIENT_TIMEOUT_MS - 1_000);
      expect(await Promise.race([pending, Promise.resolve('still waiting')])).toBe('found');
    } finally {
      jest.useRealTimers();
    }
  });
});

/** `LEASE_TTL < WAIT_BUDGET < SMALLEST_CLIENT_TIMEOUT`; the first two can be overridden on their own. */
describe('refresh-lease ordering invariant', () => {
  it('holds for the values that actually ship', () => {
    expect(CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS).toBeLessThan(SMALLEST_CLIENT_TIMEOUT_MS);
    expect(CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS).toBeGreaterThan(CONNECTOR_REFRESH_LEASE_TTL_MS);
  });

  it('anchors the mint timeout at the value every vendor token service aborts on', () => {
    // Pinned literally: this constant is the ceiling across ALL vendors, and the
    // whole invariant is measured against it. If a vendor's AbortSignal.timeout
    // is ever raised past this, THIS is the constant that must move first.
    expect(CONNECTOR_TOKEN_MINT_TIMEOUT_MS).toBe(30_000);
  });

  it.each([15_000, 40_000])('REJECTS a wait budget of %d ms, for which no agent waits', (budget) => {
    expect(() => assertLeaseOrderingInvariant(9_000, budget)).toThrow(/must be LESS than 15000/);
  });

  it('REJECTS a wait budget that gives up before a crashed holder’s lease expires', () => {
    expect(() => assertLeaseOrderingInvariant(13_000, 12_000)).toThrow(/must be GREATER than CONNECTOR_REFRESH_LEASE_TTL_MS/);
    expect(() => assertLeaseOrderingInvariant(12_000, 12_000)).toThrow(/must be GREATER than CONNECTOR_REFRESH_LEASE_TTL_MS/);
  });

  it('accepts a correctly ordered pair', () => {
    expect(() => assertLeaseOrderingInvariant(9_000, 12_000)).not.toThrow();
  });

  it('leaves a waiter still waiting when a crashed holder’s lease expires', () => {
    // The behavioural consequence of budget > TTL, stated as a margin rather
    // than a re-assertion: a waiter has real time left after the expiry.
    expect(CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS - CONNECTOR_REFRESH_LEASE_TTL_MS).toBeGreaterThanOrEqual(1_000);
  });
});
