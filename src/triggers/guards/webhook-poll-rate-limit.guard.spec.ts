import { HttpException } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { WebhookPollRateLimitGuard, WEBHOOK_POLL_RATE_LIMIT_PER_MIN } from './webhook-poll-rate-limit.guard.js';

const TRIGGER_ID = '019e1c26-0259-7f5e-95ea-a9e0f60960bc';

function mockCtx(params: Record<string, unknown> = { triggerId: TRIGGER_ID }): ExecutionContext {
  const req = { params };
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

function buildGuard(redisMock: { eval: jest.Mock }) {
  return new WebhookPollRateLimitGuard(redisMock as unknown as Redis);
}

describe('WebhookPollRateLimitGuard', () => {
  // W10: guard now uses redis.eval (Lua) for atomic INCR+TTL rather than the
  // non-atomic INCR + separate EXPIRE.  Mock `eval` instead of `incr/expire`.

  it('allows the request when count is at or under the cap', async () => {
    const redis = { eval: jest.fn().mockResolvedValue(1) };
    const guard = buildGuard(redis);
    await expect(guard.canActivate(mockCtx())).resolves.toBe(true);
    expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('INCR'), 1, `kf:whpoll:trigger:${TRIGGER_ID}:rl`, '60');
  });

  it('allows the request at exactly the cap threshold', async () => {
    const redis = { eval: jest.fn().mockResolvedValue(WEBHOOK_POLL_RATE_LIMIT_PER_MIN) };
    const guard = buildGuard(redis);
    await expect(guard.canActivate(mockCtx())).resolves.toBe(true);
  });

  it('rejects with 429 when count exceeds the cap', async () => {
    const redis = { eval: jest.fn().mockResolvedValue(WEBHOOK_POLL_RATE_LIMIT_PER_MIN + 1) };
    const guard = buildGuard(redis);
    await expect(guard.canActivate(mockCtx())).rejects.toBeInstanceOf(HttpException);
    await expect(guard.canActivate(mockCtx())).rejects.toMatchObject({ response: { error: 'too_many_requests' } });
  });

  it('fails open when Redis throws', async () => {
    const redis = { eval: jest.fn().mockRejectedValue(new Error('redis down')) };
    const guard = buildGuard(redis);
    await expect(guard.canActivate(mockCtx())).resolves.toBe(true);
  });

  it('refuses an id that is none, so it can never name the counter of an address (svc-990-01)', async () => {
    const redis = { eval: jest.fn() };
    await expect(buildGuard(redis).canActivate(mockCtx({ triggerId: 'ip:203.0.113.9' }))).rejects.toMatchObject({ response: { error: 'bad_request' } });
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('rejects with 400 when triggerId path param is missing', async () => {
    const redis = { eval: jest.fn() };
    const guard = buildGuard(redis);
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ params: {} }) }) } as unknown as ExecutionContext;
    await expect(guard.canActivate(ctx)).rejects.toMatchObject({ response: { error: 'bad_request' } });
  });
});
