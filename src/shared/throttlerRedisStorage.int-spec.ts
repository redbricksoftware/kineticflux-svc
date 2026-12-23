/**
 * Integration tests (real Redis testcontainer) for ThrottlerRedisStorage's
 * INCREMENT_LUA (SVC-TEST-003).
 *
 * throttlerRedisStorage.spec.ts hand-rolls an in-memory Redis whose `eval`
 * REIMPLEMENTS the Lua's INCR/PEXPIRE/block-key semantics in TypeScript — it
 * can pin the call shape but never the actual Lua string running inside a
 * real Redis interpreter. A bug in the Lua itself (wrong `redis.call` arg
 * order, `tonumber` on nil, pttl handling, integer-vs-float return) would
 * pass every unit test while the JS mock behaved correctly, because the mock
 * IS the thing being asserted against. This spec runs the real script
 * against a real Redis, mirroring orgTokenBucket.int-spec.ts's pattern for
 * the sibling rate-limit Lua.
 *
 * UNEXECUTED in this environment — Docker is unavailable in this worktree.
 * Typechecked via `npm run typecheck`. Run with `npm run test:int` (needs
 * Docker) in the user's next available window.
 */
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { keyCountedLocallyWithoutRedis, ThrottlerRedisStorage } from './throttlerRedisStorage.js';

let container: StartedTestContainer;
let redis: Redis;
let storage: ThrottlerRedisStorage;
let throttlerSeq = 0;
let throttlerName: string;

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  redis = new Redis({ host: container.getHost(), port: container.getMappedPort(6379), maxRetriesPerRequest: null });
  storage = new ThrottlerRedisStorage(redis);
}, 120_000);

afterAll(async () => {
  redis?.disconnect();
  await container?.stop();
});

beforeEach(() => {
  throttlerName = `test-${throttlerSeq++}`;
});

describe('ThrottlerRedisStorage.increment (real Redis Lua)', () => {
  it('increments the hit counter across calls and reports a SECONDS-truncated TTL', async () => {
    const r1 = await storage.increment('ip:1.2.3.4', 60_000, 3, 0, throttlerName);
    const r2 = await storage.increment('ip:1.2.3.4', 60_000, 3, 0, throttlerName);

    expect(r1.totalHits).toBe(1);
    expect(r2.totalHits).toBe(2);
    expect(r1.isBlocked).toBe(false);
    expect(r1.timeToExpire).toBeGreaterThan(0);
    expect(r1.timeToExpire).toBeLessThanOrEqual(60);
  });

  it('sets PEXPIRE on the first hit only — the TTL counts down, it does not reset on later hits within the window', async () => {
    await storage.increment('ip:ttl', 60_000, 10, 0, throttlerName);
    const hitKey = `kf:throttle:${throttlerName}:ip:ttl`;
    const firstTtl = await redis.pttl(hitKey);
    expect(firstTtl).toBeGreaterThan(0);

    await new Promise((resolve) => setTimeout(resolve, 50));
    await storage.increment('ip:ttl', 60_000, 10, 0, throttlerName);
    const secondTtl = await redis.pttl(hitKey);
    // A re-armed TTL would be back up near 60_000; a correctly-counting-down
    // TTL is strictly less than the first read.
    expect(secondTtl).toBeLessThan(firstTtl);
  });

  it('flips isBlocked once the limit is exceeded and arms the block key with blockDuration', async () => {
    const ttl = 60_000;
    const limit = 2;
    const blockDuration = 30_000;

    await storage.increment('ip:block', ttl, limit, blockDuration, throttlerName); // 1
    await storage.increment('ip:block', ttl, limit, blockDuration, throttlerName); // 2 == limit, not over
    const over = await storage.increment('ip:block', ttl, limit, blockDuration, throttlerName); // 3 > limit

    expect(over.totalHits).toBe(3);
    expect(over.isBlocked).toBe(true);
    expect(over.timeToBlockExpire).toBeGreaterThan(0);
    expect(over.timeToBlockExpire).toBeLessThanOrEqual(30);

    const blockKey = `kf:throttle:block:${throttlerName}:ip:block`;
    expect(await redis.exists(blockKey)).toBe(1);
  });

  it('keeps reporting blocked WITHOUT re-incrementing the hit counter while the block key is live', async () => {
    const ttl = 60_000;
    const limit = 1;
    const blockDuration = 30_000;

    await storage.increment('ip:sticky', ttl, limit, blockDuration, throttlerName); // 1
    const blocked1 = await storage.increment('ip:sticky', ttl, limit, blockDuration, throttlerName); // 2 > limit -> block armed
    expect(blocked1.isBlocked).toBe(true);
    expect(blocked1.totalHits).toBe(2);

    const blocked2 = await storage.increment('ip:sticky', ttl, limit, blockDuration, throttlerName);
    expect(blocked2.isBlocked).toBe(true);
    // NOT bumped to 3 — the Lua's early-return-on-live-block short-circuits the incr.
    expect(blocked2.totalHits).toBe(2);
  });

  it('never sets a block key when blockDuration is 0, even past the limit (falls back to timeToExpire)', async () => {
    const ttl = 60_000;
    const limit = 1;

    await storage.increment('ip:noblock', ttl, limit, 0, throttlerName); // 1
    const over = await storage.increment('ip:noblock', ttl, limit, 0, throttlerName); // 2 > limit

    expect(over.isBlocked).toBe(true);
    expect(over.timeToBlockExpire).toBeGreaterThan(0);

    const blockKey = `kf:throttle:block:${throttlerName}:ip:noblock`;
    expect(await redis.exists(blockKey)).toBe(0);
  });

  it('two concurrent increments against the same fresh key never both observe totalHits=1 (atomicity)', async () => {
    const [a, b] = await Promise.all([storage.increment('ip:race', 60_000, 100, 0, throttlerName), storage.increment('ip:race', 60_000, 100, 0, throttlerName)]);
    const hits = [a.totalHits, b.totalHits].sort((x, y) => x - y);
    expect(hits).toEqual([1, 2]);
  });
});

describe('ThrottlerRedisStorage.takeBack (real Redis Lua)', () => {
  const key = keyCountedLocallyWithoutRedis('take-back');
  const hit = () => storage.increment(key, 60_000, 2, 0, throttlerName);

  it('takes one attempt back, here and in Redis, and never goes below none (svc-962-07)', async () => {
    await storage.takeBack(key, throttlerName);
    expect(await redis.exists(`kf:throttle:${throttlerName}:${key}`)).toBe(0);
    await hit();
    await hit();
    await storage.takeBack(key, throttlerName);
    expect(await redis.pttl(`kf:throttle:${throttlerName}:${key}`)).toBeGreaterThan(0);
    expect(await hit()).toMatchObject({ totalHits: 2, isBlocked: false });
    expect(await hit()).toMatchObject({ isBlocked: true });
  });
});
