/**
 * debitOrgRunRateLimit — weighted per-org run-enqueue RESERVE (SVC-SEC-049/208).
 *
 * The guard-level spec (org-run-rate-limit.guard.spec.ts) covers the
 * weight=1 HTTP-adapter behavior end to end. This spec covers the weighted
 * (N>1) path that RunsBulkRerunService uses directly, and the weight<=0 no-op.
 */
import { HttpStatus, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { debitOrgRunRateLimit, ORG_RUN_RATE_LIMIT_PER_MIN } from './org-run-rate-limit.util.js';

const ORG_ID = '019e1711-ef2a-7935-9374-bb1d0389b913';
const LIMIT = String(ORG_RUN_RATE_LIMIT_PER_MIN);

// Plain jest.Mock bag; cast to Redis only at the call boundary, so
// `expect(redis.eval)` is not an unbound-method ref. The reserve Lua returns
// `[allowed, count]`.
function mockRedis(evalResult: [number, number] | Error) {
  return { eval: jest.fn(Array.isArray(evalResult) ? () => Promise.resolve(evalResult) : () => Promise.reject(evalResult)) };
}

const silentLogger = { warn: jest.fn() } as unknown as Logger;

describe('debitOrgRunRateLimit', () => {
  it('reserves N tokens for a single call — one bulk-rerun call resolving N rows costs N, not 1', async () => {
    const redis = mockRedis([1, ORG_RUN_RATE_LIMIT_PER_MIN]);
    await expect(debitOrgRunRateLimit(redis as unknown as Redis, ORG_ID, ORG_RUN_RATE_LIMIT_PER_MIN, silentLogger)).resolves.toBeUndefined();
    expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, `kf:run:org:${ORG_ID}:rl`, '60', String(ORG_RUN_RATE_LIMIT_PER_MIN), LIMIT);
  });

  it('throws 429 when a weighted reserve does not fit under the cap (e.g. a 500-row rerun-failed against a 60/min bucket)', async () => {
    const redis = mockRedis([0, 0]);
    await expect(debitOrgRunRateLimit(redis as unknown as Redis, ORG_ID, 500, silentLogger)).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: { code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' },
    });
  });

  it('passes the cap INTO Redis so the reject/debit decision is atomic — the caller never debits then discovers it was over', async () => {
    const redis = mockRedis([0, 0]);
    await expect(debitOrgRunRateLimit(redis as unknown as Redis, ORG_ID, 500, silentLogger)).rejects.toBeDefined();
    // Exactly one round-trip: no separate read, and crucially no compensating
    // refund call — there is nothing to refund because nothing was debited.
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(redis.eval).toHaveBeenCalledWith(expect.any(String), 1, `kf:run:org:${ORG_ID}:rl`, '60', '500', LIMIT);
  });

  it('is a no-op for weight<=0 — a rerun-failed call resolving zero matching rows costs nothing and never touches Redis', async () => {
    const redis = mockRedis([1, 999]);
    await expect(debitOrgRunRateLimit(redis as unknown as Redis, ORG_ID, 0, silentLogger)).resolves.toBeUndefined();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('fails CLOSED (503) on a Redis error regardless of weight', async () => {
    const redis = mockRedis(new Error('redis: ECONNREFUSED'));
    await expect(debitOrgRunRateLimit(redis as unknown as Redis, ORG_ID, 50, silentLogger)).rejects.toMatchObject({ status: HttpStatus.SERVICE_UNAVAILABLE });
  });
});
