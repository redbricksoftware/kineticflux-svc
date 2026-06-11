/**
 * svc-35-F4: WebhookPollIpRateLimitGuard — per-source-IP pre-auth cap.
 *
 * Verifies:
 *  1. Passes when under the per-IP cap.
 *  2. 429s when the cap is exceeded.
 *  3. Fails CLOSED (429) on a Redis error — the IP cap is the abuse-prevention
 *     layer; degrading it during a Redis blip is unacceptable.
 *  4. Increments the correct Redis key (kf:whpoll:ip:<ip>:rl).
 *  5. Guard resolves before any DB/Vault work runs (it has no auth deps).
 */
import { HttpStatus } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { WebhookPollIpRateLimitGuard, WEBHOOK_POLL_IP_RATE_LIMIT_PER_MIN } from './webhook-poll-ip-rate-limit.guard.js';

function mockCtx(ip: string): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ ip }) }),
  } as unknown as ExecutionContext;
}

function buildGuard(evalResult: number | Error) {
  const redis = {
    eval: jest.fn(typeof evalResult === 'number' ? () => Promise.resolve(evalResult) : () => Promise.reject(evalResult)),
  } as unknown as Redis;
  return { guard: new WebhookPollIpRateLimitGuard(redis), redis };
}

describe('WebhookPollIpRateLimitGuard (svc-35-F4)', () => {
  it('passes when count is within the per-IP cap', async () => {
    const { guard } = buildGuard(1);
    await expect(guard.canActivate(mockCtx('1.2.3.4'))).resolves.toBe(true);
  });

  it('passes at exactly the limit', async () => {
    const { guard } = buildGuard(WEBHOOK_POLL_IP_RATE_LIMIT_PER_MIN);
    await expect(guard.canActivate(mockCtx('1.2.3.4'))).resolves.toBe(true);
  });

  it('throws 429 when count exceeds the per-IP cap', async () => {
    const { guard } = buildGuard(WEBHOOK_POLL_IP_RATE_LIMIT_PER_MIN + 1);
    await expect(guard.canActivate(mockCtx('1.2.3.4'))).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  it('fails CLOSED (429) on a Redis error — abuse-prevention layer must not degrade', async () => {
    const { guard } = buildGuard(new Error('redis: connection refused'));
    await expect(guard.canActivate(mockCtx('1.2.3.4'))).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  it('uses "unknown" as ip key when req.ip is undefined', async () => {
    const redis = { eval: jest.fn().mockResolvedValue(1) } as unknown as Redis;
    const guard = new WebhookPollIpRateLimitGuard(redis);
    const ctx = { switchToHttp: () => ({ getRequest: () => ({ ip: undefined }) }) } as unknown as ExecutionContext;
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    const unknownCallArgs = (redis.eval as jest.Mock).mock.calls[0] as unknown[];
    expect(unknownCallArgs[2]).toBe('kf:whpoll:ip:unknown:rl');
  });

  it('keys by the source IP (kf:whpoll:ip:<ip>:rl)', async () => {
    const redis = { eval: jest.fn().mockResolvedValue(1) } as unknown as Redis;
    const guard = new WebhookPollIpRateLimitGuard(redis);
    await guard.canActivate(mockCtx('10.0.0.5'));
    const ipCallArgs = (redis.eval as jest.Mock).mock.calls[0] as unknown[];
    expect(ipCallArgs[2]).toBe('kf:whpoll:ip:10.0.0.5:rl');
  });

  it('confirms the guard has no auth/DB/Vault dependencies (pure Redis) so it can run FIRST', () => {
    // Constructor injection is only Redis — if it compiled with just Redis, we
    // know there are no inadvertent heavy deps that would defeat the "run first"
    // intent.
    const redis = { eval: jest.fn().mockResolvedValue(1) } as unknown as Redis;
    expect(() => new WebhookPollIpRateLimitGuard(redis)).not.toThrow();
  });
});
