import type { Redis } from 'ioredis';
import { RedisLeaderLockService } from './redisLeaderLock.js';

/**
 * Hand-rolled in-memory Redis mock (svc has no ioredis-mock devDep — the repo
 * convention is per-spec mocks, see healthState.service.spec.ts). Implements the
 * minimal surface RedisLeaderLockService touches:
 *  - set(key, val, 'PX', ttlMs, 'NX') → 'OK' iff key absent/expired, else null
 *  - eval(RELEASE_LUA, 1, key, token)  → 1 if stored value === token (then DEL), else 0
 *  - eval(ACQUIRE_OR_RENEW_LUA, 1, key, token, ttl) → 1 iff key unheld OR ours
 *    (then SET with TTL), else 0
 *
 * A controllable `clock` lets us simulate TTL expiry deterministically.
 */
function makeRedis(clock: { now: number }): Redis {
  const store = new Map<string, { value: string; expiresAt: number }>();

  const live = (key: string): { value: string; expiresAt: number } | undefined => {
    const entry = store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= clock.now) {
      store.delete(key);
      return undefined;
    }
    return entry;
  };

  const set = jest.fn((key: string, value: string, ...args: unknown[]): Promise<'OK' | null> => {
    const hasNX = args.includes('NX');
    const pxIdx = args.indexOf('PX');
    const ttl = pxIdx !== -1 ? (args[pxIdx + 1] as number) : 0;
    if (hasNX && live(key)) return Promise.resolve(null);
    store.set(key, { value, expiresAt: ttl > 0 ? clock.now + ttl : Number.POSITIVE_INFINITY });
    return Promise.resolve('OK');
  }) as unknown as Redis['set'];

  // Dispatches on the Lua body: the ACQUIRE_OR_RENEW script calls set(); the
  // RELEASE script does not. Mirrors the two eval sites the service uses.
  const evalFn = jest.fn((script: string, _numKeys: number, key: string, token: string, ttlStr?: string): Promise<number> => {
    if (script.includes("redis.call('set'")) {
      // acquireOrRenew: win iff unheld OR already ours, then (re)assert with TTL.
      const entry = live(key);
      if (!entry || entry.value === token) {
        const ttl = ttlStr ? Number(ttlStr) : 0;
        store.set(key, { value: token, expiresAt: ttl > 0 ? clock.now + ttl : Number.POSITIVE_INFINITY });
        return Promise.resolve(1);
      }
      return Promise.resolve(0);
    }
    // release: check-and-del.
    const entry = live(key);
    if (entry && entry.value === token) {
      store.delete(key);
      return Promise.resolve(1);
    }
    return Promise.resolve(0);
  }) as unknown as Redis['eval'];

  return { set, eval: evalFn } as unknown as Redis;
}

describe('RedisLeaderLockService', () => {
  it('acquire wins on a free lock', async () => {
    const clock = { now: 1_000 };
    const lock = new RedisLeaderLockService(makeRedis(clock));
    await expect(lock.acquire('job', 5_000)).resolves.toBe(true);
  });

  it('contend: a second instance gets false while the lock is held', async () => {
    const clock = { now: 1_000 };
    const redis = makeRedis(clock);
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);

    await expect(a.acquire('job', 5_000)).resolves.toBe(true);
    // Still within the TTL window — the second instance is locked out.
    await expect(b.acquire('job', 5_000)).resolves.toBe(false);
  });

  it('expire: the lock is re-acquirable after its TTL lapses', async () => {
    const clock = { now: 1_000 };
    const redis = makeRedis(clock);
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);

    await expect(a.acquire('job', 5_000)).resolves.toBe(true);
    await expect(b.acquire('job', 5_000)).resolves.toBe(false);

    // Advance past the TTL — the lock auto-frees and a peer can now win.
    clock.now += 5_001;
    await expect(b.acquire('job', 5_000)).resolves.toBe(true);
  });

  it('release: only the holder can delete its own lock (check-and-del)', async () => {
    const clock = { now: 1_000 };
    const redis = makeRedis(clock);
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);

    await expect(a.acquire('job', 5_000)).resolves.toBe(true);
    // b never held it — releasing is a safe no-op and does NOT free a's lock.
    await b.release('job');
    await expect(b.acquire('job', 5_000)).resolves.toBe(false);

    // a releases its own lock — now b can win immediately, before the TTL.
    await a.release('job');
    await expect(b.acquire('job', 5_000)).resolves.toBe(true);
  });

  it('acquire rejects a non-positive ttl', async () => {
    const clock = { now: 1_000 };
    const lock = new RedisLeaderLockService(makeRedis(clock));
    await expect(lock.acquire('job', 0)).rejects.toThrow(/positive integer/);
    await expect(lock.acquire('job', -5)).rejects.toThrow(/positive integer/);
  });

  it('acquireOrRenew wins a free lock and the holder can renew (extends TTL)', async () => {
    const clock = { now: 1_000 };
    const redis = makeRedis(clock);
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);

    // Fresh win → expires at 6000.
    await expect(a.acquireOrRenew('job', 5_000)).resolves.toBe(true);
    // Renew before expiry → same holder, new expiry 3000+5000=8000.
    clock.now = 3_000;
    await expect(a.acquireOrRenew('job', 5_000)).resolves.toBe(true);
    // Past the ORIGINAL TTL but within the renewed one → a peer is still denied.
    clock.now = 7_500;
    await expect(b.acquireOrRenew('job', 5_000)).resolves.toBe(false);
  });

  it('acquireOrRenew denies a peer that does not hold the lock', async () => {
    const clock = { now: 1_000 };
    const redis = makeRedis(clock);
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);

    await expect(a.acquireOrRenew('job', 5_000)).resolves.toBe(true);
    await expect(b.acquireOrRenew('job', 5_000)).resolves.toBe(false);
  });

  it('acquireOrRenew lets a peer take over after a crashed leader stops renewing', async () => {
    const clock = { now: 1_000 };
    const redis = makeRedis(clock);
    const a = new RedisLeaderLockService(redis);
    const b = new RedisLeaderLockService(redis);

    await expect(a.acquireOrRenew('job', 5_000)).resolves.toBe(true);
    // a "crashes" — never renews. Past the TTL, b takes over.
    clock.now += 5_001;
    await expect(b.acquireOrRenew('job', 5_000)).resolves.toBe(true);
    // ...and now a (the ghost) is the one denied.
    await expect(a.acquireOrRenew('job', 5_000)).resolves.toBe(false);
  });

  it('acquireOrRenew rejects a non-positive ttl', async () => {
    const lock = new RedisLeaderLockService(makeRedis({ now: 1_000 }));
    await expect(lock.acquireOrRenew('job', 0)).rejects.toThrow(/positive integer/);
    await expect(lock.acquireOrRenew('job', -5)).rejects.toThrow(/positive integer/);
  });
});
