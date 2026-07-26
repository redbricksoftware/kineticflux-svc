/**
 * debitOrgTokenBucket — shared weighted Redis token-bucket primitive.
 *
 * Verifies the weighted INCRBY contract that SVC-SEC-049/208 (bulk rerun
 * debits N tokens for an N-run call) and SVC-SEC-081 (webhook outbound
 * per-org cap) both depend on.
 */
import type { Redis } from 'ioredis';
import { debitOrgTokenBucket } from './orgTokenBucket.js';

// Plain jest.Mock bag; cast to Redis only at the call boundary, so
// `expect(redis.eval)` is not an unbound-method ref.
function mockRedis(evalImpl: (...args: unknown[]) => unknown) {
  return { eval: jest.fn(evalImpl) };
}

describe('debitOrgTokenBucket', () => {
  it('calls INCRBY with the given weight and returns the post-increment count', async () => {
    const redis = mockRedis(() => Promise.resolve(5));
    const count = await debitOrgTokenBucket(redis as unknown as Redis, 'kf:test:key', 5, 60);
    expect(count).toBe(5);
    expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, 'kf:test:key', '60', '5');
  });

  it('is a no-op (no Redis round-trip, returns 0) for a non-positive weight', async () => {
    const redis = mockRedis(() => Promise.resolve(999));
    const count = await debitOrgTokenBucket(redis as unknown as Redis, 'kf:test:key', 0, 60);
    expect(count).toBe(0);
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('propagates a Redis error to the caller (no swallowed failures — callers own fail-open/closed policy)', async () => {
    const redis = mockRedis(() => Promise.reject(new Error('redis: ECONNREFUSED')));
    await expect(debitOrgTokenBucket(redis as unknown as Redis, 'kf:test:key', 1, 60)).rejects.toThrow('ECONNREFUSED');
  });

  it('the Lua script sets EXPIRE only on the write that establishes the key (count === weight)', async () => {
    // This is a documentation-level test against a REAL Lua interpreter is out of
    // scope for a unit test (no embedded Redis here); the int-spec-worthy check is
    // the actual atomic behavior. Here we just assert the script text encodes the
    // "first write" condition as count===weight (not count===1), which is the
    // correctness fix over a plain INCR+EXPIRE-on-1 pattern once weight>1 is possible.
    const redis = mockRedis((script: unknown) => {
      expect(String(script)).toContain('if c == tonumber(ARGV[2])');
      return Promise.resolve(5);
    });
    await debitOrgTokenBucket(redis as unknown as Redis, 'kf:test:key', 5, 60);
  });
});
