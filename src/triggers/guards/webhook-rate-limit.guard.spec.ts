import { ExecutionContext, HttpException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { WebhookRateLimitGuard, WEBHOOK_RATE_LIMIT_PER_MIN } from './webhook-rate-limit.guard.js';

function makeCtx(triggerId: string): ExecutionContext {
  const req = { params: { triggerId } };
  return {
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

describe('WebhookRateLimitGuard', () => {
  // W10: guard now uses redis.eval (Lua) for atomic INCR+TTL rather than the
  // non-atomic INCR + separate EXPIRE.  Mock `eval` instead of `incr/expire`.
  let redis: { eval: jest.Mock };
  let guard: WebhookRateLimitGuard;

  beforeEach(() => {
    redis = { eval: jest.fn() };
    guard = new WebhookRateLimitGuard(redis as unknown as Redis);
  });

  it('allows the first request (count = 1, below cap)', async () => {
    redis.eval.mockResolvedValueOnce(1);
    await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
    expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('INCR'), 1, 'kf:wh:t1:rl', '60');
  });

  it('allows a request within the cap', async () => {
    redis.eval.mockResolvedValueOnce(WEBHOOK_RATE_LIMIT_PER_MIN);
    await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
  });

  it('blocks past the per-minute cap', async () => {
    redis.eval.mockResolvedValueOnce(WEBHOOK_RATE_LIMIT_PER_MIN + 1);
    await expect(guard.canActivate(makeCtx('t1'))).rejects.toBeInstanceOf(HttpException);
  });

  it('fails open if Redis errors', async () => {
    redis.eval.mockRejectedValueOnce(new Error('redis down'));
    await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
  });

  it('rejects when triggerId param is missing (defense-in-depth)', async () => {
    await expect(guard.canActivate(makeCtx(''))).rejects.toBeInstanceOf(HttpException);
  });
});
