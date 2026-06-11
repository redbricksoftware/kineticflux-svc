/**
 * XC-dos-limits-F3: OrgRunRateLimitGuard — per-org enqueue rate cap.
 *
 * Verifies:
 *  1. Passes when the org is under its per-minute enqueue cap.
 *  2. 429s (ORG_RUN_RATE_LIMIT_EXCEEDED) when the cap is exceeded.
 *  3. Fails CLOSED (429) on a Redis error — removing the cap while Redis is
 *     degraded would worsen a queue-flood attack.
 *  4. Keys on orgId (kf:run:org:<orgId>:rl), not on IP.
 *  5. 400s when orgId is missing from path params.
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { OrgRunRateLimitGuard, ORG_RUN_RATE_LIMIT_PER_MIN } from './org-run-rate-limit.guard.js';

const ORG_ID = '019e1711-ef2a-7935-9374-bb1d0389b913';

function mockCtx(orgId: string | undefined): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ params: { orgId } }) }),
  } as unknown as ExecutionContext;
}

function buildGuard(evalResult: number | Error) {
  const redis = {
    eval: jest.fn(
      typeof evalResult === 'number'
        ? () => Promise.resolve(evalResult)
        : () => Promise.reject(evalResult),
    ),
  } as unknown as Redis;
  return { guard: new OrgRunRateLimitGuard(redis), redis };
}

describe('OrgRunRateLimitGuard (XC-dos-limits-F3)', () => {
  it('passes when the org is under the per-minute cap', async () => {
    const { guard } = buildGuard(1);
    await expect(guard.canActivate(mockCtx(ORG_ID))).resolves.toBe(true);
  });

  it('passes at exactly the limit', async () => {
    const { guard } = buildGuard(ORG_RUN_RATE_LIMIT_PER_MIN);
    await expect(guard.canActivate(mockCtx(ORG_ID))).resolves.toBe(true);
  });

  it('throws 429 ORG_RUN_RATE_LIMIT_EXCEEDED when count exceeds the per-org cap', async () => {
    const { guard } = buildGuard(ORG_RUN_RATE_LIMIT_PER_MIN + 1);
    await expect(guard.canActivate(mockCtx(ORG_ID))).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
      response: { code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' },
    });
  });

  it('fails CLOSED (429) on a Redis error — must not silently allow flooding during Redis degradation', async () => {
    const { guard } = buildGuard(new Error('redis: ECONNREFUSED'));
    await expect(guard.canActivate(mockCtx(ORG_ID))).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  it('throws 400 bad_request when orgId is missing', async () => {
    const { guard } = buildGuard(1);
    await expect(guard.canActivate(mockCtx(undefined))).rejects.toMatchObject({
      status: HttpStatus.BAD_REQUEST,
    });
  });

  it('keys by orgId (kf:run:org:<orgId>:rl), not by IP', async () => {
    const redis = { eval: jest.fn().mockResolvedValue(1) } as unknown as Redis;
    const guard = new OrgRunRateLimitGuard(redis);
    await guard.canActivate(mockCtx(ORG_ID));
    expect((redis.eval as jest.Mock).mock.calls[0][2]).toBe(`kf:run:org:${ORG_ID}:rl`);
  });

  it('uses a different Redis key for a different orgId (tenant isolation)', async () => {
    const OTHER_ORG = '11111111-1111-4111-9111-111111111111';
    const redis = { eval: jest.fn().mockResolvedValue(1) } as unknown as Redis;
    const guard = new OrgRunRateLimitGuard(redis);
    await guard.canActivate(mockCtx(ORG_ID));
    await guard.canActivate(mockCtx(OTHER_ORG));
    const keys = (redis.eval as jest.Mock).mock.calls.map((c: unknown[]) => c[2]);
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[0]).toContain(ORG_ID);
    expect(keys[1]).toContain(OTHER_ORG);
  });
});
