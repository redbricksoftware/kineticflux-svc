import { HttpException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { WebhookPollRateLimitGuard, WEBHOOK_POLL_RATE_LIMIT_PER_MIN } from './webhook-poll-rate-limit.guard.js';

const TRIGGER_ID = '019e1c26-0259-7f5e-95ea-a9e0f60960bc';

function mockCtx(params: Record<string, unknown> = { triggerId: TRIGGER_ID }): ExecutionContext {
  const req = { params };
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function buildGuard(redisMock: { incr: jest.Mock; expire: jest.Mock }) {
  return new WebhookPollRateLimitGuard(redisMock as unknown as Redis);
}

describe('WebhookPollRateLimitGuard', () => {
  it('allows the request when count is at or under the cap', async () => {
    const redis = { incr: jest.fn().mockResolvedValue(1), expire: jest.fn().mockResolvedValue(1) };
    const guard = buildGuard(redis);
    await expect(guard.canActivate(mockCtx())).resolves.toBe(true);
    expect(redis.incr).toHaveBeenCalledWith(`kf:whpoll:${TRIGGER_ID}:rl`);
    expect(redis.expire).toHaveBeenCalledWith(`kf:whpoll:${TRIGGER_ID}:rl`, 60);
  });

  it('does NOT call EXPIRE on subsequent hits within the window', async () => {
    const redis = { incr: jest.fn().mockResolvedValue(2), expire: jest.fn() };
    const guard = buildGuard(redis);
    await expect(guard.canActivate(mockCtx())).resolves.toBe(true);
    expect(redis.expire).not.toHaveBeenCalled();
  });

  it('rejects with 429 when count exceeds the cap', async () => {
    const redis = { incr: jest.fn().mockResolvedValue(WEBHOOK_POLL_RATE_LIMIT_PER_MIN + 1), expire: jest.fn() };
    const guard = buildGuard(redis);
    await expect(guard.canActivate(mockCtx())).rejects.toBeInstanceOf(HttpException);
    await expect(guard.canActivate(mockCtx())).rejects.toMatchObject({ response: { error: 'too_many_requests' } });
  });

  it('fails open when Redis throws', async () => {
    const redis = { incr: jest.fn().mockRejectedValue(new Error('redis down')), expire: jest.fn() };
    const guard = buildGuard(redis);
    await expect(guard.canActivate(mockCtx())).resolves.toBe(true);
  });

  it('rejects with 400 when triggerId path param is missing', async () => {
    const redis = { incr: jest.fn(), expire: jest.fn() };
    const guard = buildGuard(redis);
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ params: {} }) }) } as unknown as ExecutionContext;
    await expect(guard.canActivate(ctx)).rejects.toMatchObject({ response: { error: 'bad_request' } });
  });
});
