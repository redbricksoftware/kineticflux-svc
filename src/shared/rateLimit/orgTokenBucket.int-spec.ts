/**
 * Integration tests (real Redis testcontainer) for the token-bucket Lua.
 *
 * The unit specs mock `redis.eval`, so they can pin the call shape but never
 * the SCRIPT — and the script is where the correctness lives: whether a
 * rejected reserve leaves the counter untouched, and whether EXPIRE is set on
 * the write that establishes the key. A real Redis is the only thing that can
 * answer either.
 */
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { debitOrgTokenBucket, reserveOrgTokenBucket, reserveUpToOrgTokenBucket } from './orgTokenBucket.js';

const WINDOW = 60;
const LIMIT = 60;

let container: StartedTestContainer;
let redis: Redis;
let key: string;
let keySeq = 0;

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  redis = new Redis({ host: container.getHost(), port: container.getMappedPort(6379), maxRetriesPerRequest: null });
}, 120_000);

afterAll(async () => {
  redis?.disconnect();
  await container?.stop();
});

beforeEach(() => {
  key = `kf:test:bucket:${keySeq++}`;
});

/** Current bucket level as an integer (0 when the key does not exist). */
async function level(): Promise<number> {
  return Number((await redis.get(key)) ?? '0');
}

describe('reserveOrgTokenBucket (real Redis)', () => {
  it('admits a weight that fits and returns the post-debit count', async () => {
    await expect(reserveOrgTokenBucket(redis, key, 10, WINDOW, LIMIT)).resolves.toEqual({ allowed: true, count: 10 });
    expect(await level()).toBe(10);
  });

  it('rejects a weight above the cap WITHOUT debiting — the bucket is left at zero', async () => {
    await expect(reserveOrgTokenBucket(redis, key, 500, WINDOW, LIMIT)).resolves.toEqual({ allowed: false, count: 0 });
    expect(await level()).toBe(0);
    // The key was never created, so no stray TTL-less key is left behind either.
    expect(await redis.exists(key)).toBe(0);
  });

  it('leaves a partially-filled bucket exactly as it was when an oversized reserve bounces', async () => {
    await reserveOrgTokenBucket(redis, key, 55, WINDOW, LIMIT);
    await expect(reserveOrgTokenBucket(redis, key, 500, WINDOW, LIMIT)).resolves.toEqual({ allowed: false, count: 55 });
    expect(await level()).toBe(55);

    // And the remaining capacity is still spendable — this is the property the
    // old debit-then-check broke: the rejected call used to leave the bucket at
    // 555, locking the org out of every single-run creation for the window.
    for (let i = 0; i < 5; i++) {
      await expect(reserveOrgTokenBucket(redis, key, 1, WINDOW, LIMIT)).resolves.toMatchObject({ allowed: true });
    }
    expect(await level()).toBe(LIMIT);
    await expect(reserveOrgTokenBucket(redis, key, 1, WINDOW, LIMIT)).resolves.toMatchObject({ allowed: false });
  });

  it('admits a weight that exactly fills the bucket, and rejects the next token', async () => {
    await expect(reserveOrgTokenBucket(redis, key, LIMIT, WINDOW, LIMIT)).resolves.toEqual({ allowed: true, count: LIMIT });
    await expect(reserveOrgTokenBucket(redis, key, 1, WINDOW, LIMIT)).resolves.toEqual({ allowed: false, count: LIMIT });
    expect(await level()).toBe(LIMIT);
  });

  it('sets the window TTL on the reserve that establishes the key, and does not extend it on later ones', async () => {
    await reserveOrgTokenBucket(redis, key, 5, WINDOW, LIMIT);
    const firstTtl = await redis.ttl(key);
    expect(firstTtl).toBeGreaterThan(0);
    expect(firstTtl).toBeLessThanOrEqual(WINDOW);

    // A second reserve must NOT re-arm the TTL — a steady trickle of calls
    // would otherwise hold the window open forever and never let it roll.
    await reserveOrgTokenBucket(redis, key, 5, WINDOW, LIMIT);
    expect(await redis.ttl(key)).toBeLessThanOrEqual(firstTtl);
    expect(await level()).toBe(10);
  });

  it('never overshoots the cap under concurrent reserves for the last tokens', async () => {
    await reserveOrgTokenBucket(redis, key, LIMIT - 3, WINDOW, LIMIT);
    const results = await Promise.all(Array.from({ length: 20 }, () => reserveOrgTokenBucket(redis, key, 1, WINDOW, LIMIT)));
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
    expect(await level()).toBe(LIMIT);
  });

  it('is a no-op for a non-positive weight — no key is created', async () => {
    await expect(reserveOrgTokenBucket(redis, key, 0, WINDOW, LIMIT)).resolves.toEqual({ allowed: true, count: 0 });
    expect(await redis.exists(key)).toBe(0);
  });
});

describe('debitOrgTokenBucket (real Redis) — unconditional variant still used by webhook outbound', () => {
  it('increments by the weight and returns the post-increment count', async () => {
    await expect(debitOrgTokenBucket(redis, key, 5, WINDOW)).resolves.toBe(5);
    await expect(debitOrgTokenBucket(redis, key, 5, WINDOW)).resolves.toBe(10);
  });

  it('applies the FULL weight even when it blows past a cap — the poisoning the run-enqueue bucket had to stop doing', async () => {
    // This is the old debit-then-check shape, kept here as the explicit
    // contrast. The caller could only discover it was over AFTER the tokens
    // were spent, and the bucket stayed at 500 against a 60/min cap for the
    // rest of the window — locking the org out of all run creation.
    await expect(debitOrgTokenBucket(redis, key, 500, WINDOW)).resolves.toBe(500);
    expect(await level()).toBe(500);

    // reserveOrgTokenBucket, given the same weight and cap, spends nothing.
    const fresh = `${key}:reserve`;
    await expect(reserveOrgTokenBucket(redis, fresh, 500, WINDOW, LIMIT)).resolves.toEqual({ allowed: false, count: 0 });
    expect(Number((await redis.get(fresh)) ?? '0')).toBe(0);
  });

  it('sets the TTL on the write that establishes the key', async () => {
    await debitOrgTokenBucket(redis, key, 5, WINDOW);
    const ttl = await redis.ttl(key);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(WINDOW);
  });
});

describe('reserveUpToOrgTokenBucket (real Redis)', () => {
  it('takes what is left, never more, and lets the key expire', async () => {
    await expect(reserveUpToOrgTokenBucket(redis, key, 40, WINDOW, LIMIT)).resolves.toBe(40);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    await expect(reserveUpToOrgTokenBucket(redis, key, 40, WINDOW, LIMIT)).resolves.toBe(20);
    await expect(reserveUpToOrgTokenBucket(redis, key, 40, WINDOW, LIMIT)).resolves.toBe(0);
    expect(await level()).toBe(LIMIT);
  });
});
