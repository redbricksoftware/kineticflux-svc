import type { Redis } from 'ioredis';
import { RedisLeaderLockService } from './redisLeaderLock.js';

/**
 * Hand-rolled in-memory Redis mock (svc has no ioredis-mock devDep — the repo
 * convention is per-spec mocks, see healthState.service.spec.ts). Implements the
 * minimal surface RedisLeaderLockService touches:
 *  - set(key, val, 'PX', ttlMs, 'NX') → 'OK' iff key absent/expired, else null
 *  - eval(RELEASE_LUA, 1, key, token)  → 1 if stored value === token (then DEL), else 0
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

  // Only the check-and-del RELEASE_LUA is exercised here.
  const evalFn = jest.fn((_script: string, _numKeys: number, key: string, token: string): Promise<number> => {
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
});
