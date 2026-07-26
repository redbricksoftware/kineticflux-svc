/**
 * acquireSemaphoreSlot / releaseSemaphoreSlot — the cross-pod concurrency
 * primitive SVC-DIAG-5 bounds auto-diagnosis LLM fan-out with.
 *
 * These are unit tests over a mocked ioredis: they pin the CALL CONTRACT (arg
 * order, return mapping, the invariants the Lua text must encode). The atomic
 * behavior itself is Redis's to guarantee — same posture as the sibling
 * `orgTokenBucket.spec.ts`, which documents why a real-Lua assertion is out of
 * scope for a unit test.
 */
import type { Redis } from 'ioredis';
import { acquireSemaphoreSlot, releaseSemaphoreSlot } from './redisSemaphore.js';

function mockRedis(evalImpl: (...args: unknown[]) => unknown = () => Promise.resolve(1)) {
  return { eval: jest.fn(evalImpl), zrem: jest.fn(() => Promise.resolve(1)) };
}

describe('acquireSemaphoreSlot', () => {
  it('passes key/now/ttl/limit/token to the script and maps 1 → true', async () => {
    const redis = mockRedis(() => Promise.resolve(1));
    const ok = await acquireSemaphoreSlot(redis as unknown as Redis, 'kf:test:sem', 3, 180_000, 'tok-a', 1_000);
    expect(ok).toBe(true);
    expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:test:sem', '1000', '180000', '3', 'tok-a');
  });

  it('maps 0 → false (every slot taken) — and is non-blocking, i.e. it returns rather than waiting', async () => {
    const redis = mockRedis(() => Promise.resolve(0));
    await expect(acquireSemaphoreSlot(redis as unknown as Redis, 'kf:test:sem', 3, 180_000, 'tok-b')).resolves.toBe(false);
  });

  it('propagates a Redis error rather than swallowing it (callers own fail-open/closed policy)', async () => {
    const redis = mockRedis(() => Promise.reject(new Error('redis: ECONNREFUSED')));
    await expect(acquireSemaphoreSlot(redis as unknown as Redis, 'kf:test:sem', 3, 180_000, 'tok-c')).rejects.toThrow('ECONNREFUSED');
  });

  it('defaults nowMs to the wall clock so callers need not thread a timestamp', async () => {
    const redis = mockRedis();
    const before = Date.now();
    await acquireSemaphoreSlot(redis as unknown as Redis, 'kf:test:sem', 3, 180_000, 'tok-d');
    const sentNow = Number(redis.eval.mock.calls[0][3]);
    expect(sentNow).toBeGreaterThanOrEqual(before);
    expect(sentNow).toBeLessThanOrEqual(Date.now());
  });

  describe('the Lua script encodes the crash-safety invariants', () => {
    async function scriptText(): Promise<string> {
      const redis = mockRedis();
      await acquireSemaphoreSlot(redis as unknown as Redis, 'k', 1, 1, 't');
      return String(redis.eval.mock.calls[0][0]);
    }

    it('drops holders whose expiry score has passed BEFORE counting — a SIGKILLed pod must not leak its slot forever', async () => {
      const lua = await scriptText();
      expect(lua).toContain('ZREMRANGEBYSCORE');
      expect(lua.indexOf('ZREMRANGEBYSCORE')).toBeLessThan(lua.indexOf('ZCARD'));
    });

    it('counts and inserts inside the same script — a check-then-act split is exactly the race this exists to close', async () => {
      const lua = await scriptText();
      expect(lua).toContain('ZCARD');
      expect(lua).toContain('ZADD');
      expect(lua.indexOf('ZCARD')).toBeLessThan(lua.indexOf('ZADD'));
    });

    it('refreshes the key TTL on admission so the newest holder cannot outlive the key', async () => {
      expect(await scriptText()).toContain('PEXPIRE');
    });
  });
});

describe('releaseSemaphoreSlot', () => {
  it('removes exactly this holder token', async () => {
    const redis = mockRedis();
    await releaseSemaphoreSlot(redis as unknown as Redis, 'kf:test:sem', 'tok-a');
    expect(redis.zrem).toHaveBeenCalledWith('kf:test:sem', 'tok-a');
  });

  it('is safe on a slot that already lapsed (ZREM of an absent member is a no-op)', async () => {
    const redis = mockRedis();
    redis.zrem.mockResolvedValueOnce(0);
    await expect(releaseSemaphoreSlot(redis as unknown as Redis, 'kf:test:sem', 'gone')).resolves.toBeUndefined();
  });
});
