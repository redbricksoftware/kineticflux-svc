import type { Redis } from 'ioredis';
import { ThrottlerRedisStorage } from './throttlerRedisStorage.js';

/**
 * Hand-rolled in-memory Redis that faithfully emulates the INCREMENT_LUA the
 * storage runs (svc has no ioredis-mock devDep; per-spec mocks are the repo
 * convention). The eval callback reproduces the script's INCR + PEXPIRE +
 * block-key semantics against a controllable `clock`, so the deny path and TTL
 * accounting are genuinely exercised despite the e2e throttler being skipped
 * under NODE_ENV=test.
 */
function makeRedis(clock: { now: number }): Redis {
  const counters = new Map<string, { value: number; expiresAt: number }>();
  const blocks = new Map<string, number>(); // key -> expiresAt

  const evalFn = jest.fn((_script: string, _numKeys: number, hitKey: string, blockKey: string, ttlStr: string, limitStr: string, blockStr: string): Promise<[number, number, number, number]> => {
    const ttl = Number(ttlStr);
    const limit = Number(limitStr);
    const blockDuration = Number(blockStr);

    // Expire stale entries first (emulates Redis key expiry).
    const counter = counters.get(hitKey);
    if (counter && counter.expiresAt <= clock.now) counters.delete(hitKey);
    const blockExpiresAt = blocks.get(blockKey);
    if (blockExpiresAt !== undefined && blockExpiresAt <= clock.now) blocks.delete(blockKey);

    const liveBlockExpiresAt = blocks.get(blockKey);
    const blockPttl = liveBlockExpiresAt !== undefined ? liveBlockExpiresAt - clock.now : 0;
    if (blockPttl > 0) {
      const liveCounter = counters.get(hitKey);
      const hits = liveCounter?.value ?? 0;
      const hitRemaining = liveCounter !== undefined ? liveCounter.expiresAt - clock.now : -2;
      return Promise.resolve([hits, hitRemaining, 1, blockPttl]);
    }

    const existing = counters.get(hitKey);
    const totalHits = (existing?.value ?? 0) + 1;
    const expiresAt = existing ? existing.expiresAt : clock.now + ttl;
    counters.set(hitKey, { value: totalHits, expiresAt });
    const timeToExpire = expiresAt - clock.now;

    let isBlocked = 0;
    let timeToBlockExpire = 0;
    if (totalHits > limit) {
      if (blockDuration > 0) {
        blocks.set(blockKey, clock.now + blockDuration);
        timeToBlockExpire = blockDuration;
      } else {
        timeToBlockExpire = timeToExpire;
      }
      isBlocked = 1;
    }
    return Promise.resolve([totalHits, timeToExpire, isBlocked, timeToBlockExpire]);
  }) as unknown as Redis['eval'];

  return { eval: evalFn } as unknown as Redis;
}

describe('ThrottlerRedisStorage', () => {
  it('increments the hit counter across calls within the window', async () => {
    const clock = { now: 0 };
    const storage = new ThrottlerRedisStorage(makeRedis(clock));

    const r1 = await storage.increment('ip:1.2.3.4', 60_000, 3, 0, 'default');
    const r2 = await storage.increment('ip:1.2.3.4', 60_000, 3, 0, 'default');

    expect(r1.totalHits).toBe(1);
    expect(r2.totalHits).toBe(2);
    expect(r1.isBlocked).toBe(false);
    // timeToExpire is returned in SECONDS (ms PTTL / 1000, ceil).
    expect(r1.timeToExpire).toBe(60);
  });

  it('flips isBlocked once the limit is exceeded', async () => {
    const clock = { now: 0 };
    const storage = new ThrottlerRedisStorage(makeRedis(clock));
    const ttl = 60_000;
    const limit = 2;
    const blockDuration = 30_000;

    await storage.increment('ip:5', ttl, limit, blockDuration, 'auth'); // 1
    await storage.increment('ip:5', ttl, limit, blockDuration, 'auth'); // 2 (== limit, not over)
    const over = await storage.increment('ip:5', ttl, limit, blockDuration, 'auth'); // 3 > limit

    expect(over.totalHits).toBe(3);
    expect(over.isBlocked).toBe(true);
    expect(over.timeToBlockExpire).toBe(30); // 30_000ms -> 30s
  });

  it('keeps reporting blocked (without re-incrementing the window) while the block holds', async () => {
    const clock = { now: 0 };
    const storage = new ThrottlerRedisStorage(makeRedis(clock));
    const ttl = 60_000;
    const limit = 1;
    const blockDuration = 30_000;

    await storage.increment('ip:6', ttl, limit, blockDuration, 'auth'); // 1
    const blocked1 = await storage.increment('ip:6', ttl, limit, blockDuration, 'auth'); // 2 > limit -> block armed
    expect(blocked1.isBlocked).toBe(true);
    expect(blocked1.totalHits).toBe(2);

    // While blocked, further calls stay blocked and do NOT bump the counter.
    const blocked2 = await storage.increment('ip:6', ttl, limit, blockDuration, 'auth');
    expect(blocked2.isBlocked).toBe(true);
    expect(blocked2.totalHits).toBe(2);
  });

  it('resets after the window TTL expires (counter starts fresh)', async () => {
    const clock = { now: 0 };
    const storage = new ThrottlerRedisStorage(makeRedis(clock));
    const ttl = 60_000;

    await storage.increment('ip:7', ttl, 5, 0, 'default'); // 1
    await storage.increment('ip:7', ttl, 5, 0, 'default'); // 2

    clock.now += 60_001; // window lapses
    const fresh = await storage.increment('ip:7', ttl, 5, 0, 'default');
    expect(fresh.totalHits).toBe(1);
    expect(fresh.isBlocked).toBe(false);
  });
});
