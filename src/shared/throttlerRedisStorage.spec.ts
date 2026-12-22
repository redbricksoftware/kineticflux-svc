import type { Redis } from 'ioredis';
import { createHash } from 'node:crypto';
import { LocalThrottleCounters } from './localThrottleCounters.js';
import { countLocallyWithoutRedis, REDIS_RETRY_INTERVAL_MS, ThrottlerRedisStorage } from './throttlerRedisStorage.js';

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

  return { eval: evalFn, on: jest.fn() } as unknown as Redis;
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

describe('a route that is counted by each server while Redis is down (D42)', () => {
  const TTL = 60_000;
  const LIMIT = 3;
  const context = { getClass: () => ({ name: 'AuthController' }), getHandler: () => ({ name: 'login' }) } as unknown as Parameters<typeof countLocallyWithoutRedis>[0];
  const key = (tracker: string): string => countLocallyWithoutRedis(context, tracker, 'default');

  /** A Redis whose state the test decides; `counts` is what it remembers. */
  function setup() {
    const clock = { now: Date.now() };
    let redis = makeRedis(clock);
    let down = false;
    let onClose = (): void => undefined;
    const evalFn = jest.fn((...args: unknown[]) => (down ? Promise.reject(new Error('Command timed out')) : (redis.eval as unknown as (...a: unknown[]) => Promise<unknown>)(...args)));
    const storage = new ThrottlerRedisStorage({ eval: evalFn, on: (_event: string, listener: () => void) => (onClose = listener) } as unknown as Redis);
    return {
      evalFn,
      setDown: (value: boolean) => void (down = value),
      restartEmpty: () => {
        redis = makeRedis(clock);
        onClose();
      },
      pass: (ms: number) => {
        clock.now += ms;
        jest.setSystemTime(clock.now);
      },
      attempt: async (tracker = 'user:a') => (await storage.increment(key(tracker), TTL, LIMIT, TTL, 'default')).isBlocked,
      storage,
    };
  }
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('keeps the key apart per route, throttler and tracker, and never holds the user name', () => {
    expect(key('user:a')).toMatch(/^local-without-redis:[0-9a-f]{64}$/);
    expect(key('user:a')).not.toBe(key('user:b'));
    expect(key('user:a')).toContain(createHash('sha256').update('AuthController-login-default-user:a').digest('hex'));
  });

  it('counts here during the outage and blocks after the limit', async () => {
    const t = setup();
    t.setDown(true);
    expect([await t.attempt(), await t.attempt(), await t.attempt(), await t.attempt(), await t.attempt('user:b')]).toEqual([false, false, false, true, false]);
    t.pass(TTL);
    expect(await t.attempt()).toBe(false);
  });

  it('refuses with 503 on every other route', async () => {
    const t = setup();
    t.setDown(true);
    await expect(t.storage.increment('0123abcd', TTL, LIMIT, TTL, 'default')).rejects.toMatchObject({ status: 503, retryAfterSeconds: 5, response: { code: 'REDIS_UNAVAILABLE' }, cause: new Error('Command timed out') });
  });

  it('asks a Redis that is down once in a while only, and returns to it', async () => {
    const t = setup();
    t.setDown(true);
    for (const who of ['a', 'b', 'c', 'd']) await t.attempt(who);
    expect(t.evalFn).toHaveBeenCalledTimes(1);
    t.pass(REDIS_RETRY_INTERVAL_MS);
    await Promise.all([t.attempt('e'), t.attempt('f')]);
    expect(t.evalFn).toHaveBeenCalledTimes(2);
    t.setDown(false);
    t.pass(REDIS_RETRY_INTERVAL_MS);
    for (const who of ['g', 'h', 'i']) await t.attempt(who);
    expect(t.evalFn).toHaveBeenCalledTimes(5);
  });

  it('attempts before, during and after an outage add up, however often Redis comes and goes', async () => {
    const t = setup();
    const blocked = [await t.attempt()];
    for (let i = 0; i < 4; i++) {
      t.setDown(i % 2 === 0);
      t.pass(REDIS_RETRY_INTERVAL_MS);
      blocked.push(await t.attempt());
    }
    expect(blocked).toEqual([false, false, false, true, true]);
  });

  it('a Redis that restarts empty between two attempts gives no new ones', async () => {
    const t = setup();
    for (let i = 0; i < LIMIT; i++) expect(await t.attempt()).toBe(false);
    t.restartEmpty();
    expect(await t.attempt()).toBe(true);
  });

  it('while Redis works its count alone decides: windows of this server start at other times', async () => {
    const t = setup();
    // Another server opened the shared window 50 s ago.
    const shared = key('user:a');
    await t.evalFn('', 2, `kf:throttle:default:${shared}`, `kf:throttle:block:default:${shared}`, String(TTL), '3', '0');
    t.pass(50_000);
    expect([await t.attempt(), await t.attempt()]).toEqual([false, false]);
    t.pass(10_001);
    expect([await t.attempt(), await t.attempt(), await t.attempt()]).toEqual([false, false, false]);
  });

  it('memory is bounded, and a flood of made-up names does not wipe the count of an account under attack', () => {
    const counters = new LocalThrottleCounters(100);
    for (let i = 0; i < 3; i++) counters.hit('victim', TTL, LIMIT, TTL);
    for (let i = 0; i < 1_000; i++) counters.hit(`made-up-${i}`, TTL, LIMIT, TTL);
    expect(counters.size).toBeLessThanOrEqual(100);
    expect(counters.hit('victim', TTL, LIMIT, TTL).isBlocked).toBe(true);
  });
});
