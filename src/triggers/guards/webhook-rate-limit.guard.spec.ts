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
  let redis: { incr: jest.Mock; expire: jest.Mock };
  let guard: WebhookRateLimitGuard;

  beforeEach(() => {
    redis = { incr: jest.fn(), expire: jest.fn() };
    guard = new WebhookRateLimitGuard(redis as unknown as Redis);
  });

  it('allows the first request', async () => {
    redis.incr.mockResolvedValueOnce(1);
    redis.expire.mockResolvedValueOnce(1);
    await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
    expect(redis.incr).toHaveBeenCalledWith('kf:wh:t1:rl');
    expect(redis.expire).toHaveBeenCalledWith('kf:wh:t1:rl', 60);
  });

  it('only sets EXPIRE on first increment', async () => {
    redis.incr.mockResolvedValueOnce(2);
    await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
    expect(redis.expire).not.toHaveBeenCalled();
  });

  it('blocks past the per-minute cap', async () => {
    redis.incr.mockResolvedValueOnce(WEBHOOK_RATE_LIMIT_PER_MIN + 1);
    await expect(guard.canActivate(makeCtx('t1'))).rejects.toBeInstanceOf(HttpException);
  });

  it('fails open if Redis errors', async () => {
    redis.incr.mockRejectedValueOnce(new Error('redis down'));
    await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
  });

  it('rejects when triggerId param is missing (defense-in-depth)', async () => {
    await expect(guard.canActivate(makeCtx(''))).rejects.toBeInstanceOf(HttpException);
  });
});
