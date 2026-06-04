import { ExecutionContext, HttpException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { WebhookRateLimitGuard, WEBHOOK_RATE_LIMIT_PER_MIN, WEBHOOK_IP_RATE_LIMIT_PER_MIN } from './webhook-rate-limit.guard.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';

function makeCtx(triggerId: string, ip = '203.0.113.7'): ExecutionContext {
  const req = { params: { triggerId }, ip };
  return {
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
}

/** Distinguish the two eval calls by Redis key: IP key (`kf:wh:ip:`) vs trigger key. */
function isIpKey(key: unknown): boolean {
  return typeof key === 'string' && key.startsWith('kf:wh:ip:');
}

describe('WebhookRateLimitGuard', () => {
  // W10: guard uses redis.eval (Lua) for atomic INCR+TTL. Two eval calls per
  // request: the per-IP cap (first), then the per-trigger cap (second).
  let redis: { eval: jest.Mock };
  let guard: WebhookRateLimitGuard;

  beforeEach(() => {
    redis = { eval: jest.fn() };
    guard = new WebhookRateLimitGuard(redis as unknown as Redis);
  });

  /** Stage both eval layers: IP returns `ipCount`, trigger returns `triggerCount`. */
  function stage(ipCount: number, triggerCount: number): void {
    redis.eval.mockImplementation((_lua: string, _n: number, key: string) => Promise.resolve(isIpKey(key) ? ipCount : triggerCount));
  }

  describe('per-trigger functional cap', () => {
    it('allows the first request (count = 1, below cap)', async () => {
      stage(1, 1);
      await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
      expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('INCR'), 1, 'kf:wh:t1:rl', '60');
    });

    it('allows a request within the cap', async () => {
      stage(1, WEBHOOK_RATE_LIMIT_PER_MIN);
      await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
    });

    it('blocks past the per-minute per-trigger cap', async () => {
      stage(1, WEBHOOK_RATE_LIMIT_PER_MIN + 1);
      await expect(guard.canActivate(makeCtx('t1'))).rejects.toBeInstanceOf(HttpException);
    });

    it('allows the first request after a Redis error on the TRIGGER check (degrades to in-process counter)', async () => {
      // IP check passes; trigger check errors → fail-open to in-process counter.
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.resolve(1) : Promise.reject(new Error('redis down'))));
      await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
    });

    it('STILL enforces the trigger cap via the in-process fallback when Redis keeps erroring on the trigger check', async () => {
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.resolve(1) : Promise.reject(new Error('redis down'))));
      for (let i = 0; i < WEBHOOK_RATE_LIMIT_PER_MIN; i++) {
        await expect(guard.canActivate(makeCtx('t-flood'))).resolves.toBe(true);
      }
      await expect(guard.canActivate(makeCtx('t-flood'))).rejects.toBeInstanceOf(HttpException);
    });

    it('in-process fallback is keyed per-trigger (one flooded trigger does not block another)', async () => {
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.resolve(1) : Promise.reject(new Error('redis down'))));
      for (let i = 0; i < WEBHOOK_RATE_LIMIT_PER_MIN + 5; i++) {
        await guard.canActivate(makeCtx('t-noisy')).catch(() => undefined);
      }
      await expect(guard.canActivate(makeCtx('t-quiet'))).resolves.toBe(true);
    });
  });

  describe('per-source-IP abuse cap (svc-flows-runs-4)', () => {
    it('allows a request within the IP cap', async () => {
      stage(WEBHOOK_IP_RATE_LIMIT_PER_MIN, 1);
      await expect(guard.canActivate(makeCtx('t1'))).resolves.toBe(true);
    });

    it('blocks (429) past the per-IP cap even when the per-trigger cap is fine', async () => {
      stage(WEBHOOK_IP_RATE_LIMIT_PER_MIN + 1, 1);
      await expect(guard.canActivate(makeCtx('t1'))).rejects.toBeInstanceOf(HttpException);
    });

    it('keys the IP bucket by the request IP', async () => {
      stage(1, 1);
      await guard.canActivate(makeCtx('t1', '198.51.100.42'));
      expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('INCR'), 1, 'kf:wh:ip:198.51.100.42:rl', '60');
    });

    it('fails CLOSED (429) on a Redis error during the IP check — the abuse layer must not degrade', async () => {
      // IP check errors → must throw 429 (NOT fall through to the trigger layer).
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.reject(new Error('redis down')) : Promise.resolve(1)));
      await expect(guard.canActivate(makeCtx('t1'))).rejects.toBeInstanceOf(HttpException);
    });

    it('checks the IP layer BEFORE the trigger layer (flood is rejected without touching the trigger counter)', async () => {
      // IP over cap → reject; the trigger eval must never run.
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => {
        if (isIpKey(key)) return Promise.resolve(WEBHOOK_IP_RATE_LIMIT_PER_MIN + 1);
        throw new Error('trigger eval should not be reached when IP cap is exceeded');
      });
      await expect(guard.canActivate(makeCtx('t1'))).rejects.toBeInstanceOf(HttpException);
      const calls = redis.eval.mock.calls as unknown as unknown[][];
      const triggerCalls = calls.filter((c) => !isIpKey(c[2]));
      expect(triggerCalls).toHaveLength(0);
    });
  });

  describe('fail-open / fail-closed observability metrics (svc-flows-runs-12 / -4)', () => {
    it('increments webhookRlFailOpen when the per-trigger Redis check errors (fail-open path)', async () => {
      const spy = jest.spyOn(KFMetrics.webhookRlFailOpen, 'add').mockImplementation(() => undefined);
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.resolve(1) : Promise.reject(new Error('redis down'))));
      await guard.canActivate(makeCtx('t1'));
      expect(spy).toHaveBeenCalledWith(1);
      spy.mockRestore();
    });

    it('increments webhookIpRlRedisError and fails closed when the IP Redis check errors', async () => {
      const spy = jest.spyOn(KFMetrics.webhookIpRlRedisError, 'add').mockImplementation(() => undefined);
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.reject(new Error('redis down')) : Promise.resolve(1)));
      await expect(guard.canActivate(makeCtx('t1'))).rejects.toBeInstanceOf(HttpException);
      expect(spy).toHaveBeenCalledWith(1);
      spy.mockRestore();
    });

    it('increments webhookIpRlExceeded when the IP cap is exceeded', async () => {
      const spy = jest.spyOn(KFMetrics.webhookIpRlExceeded, 'add').mockImplementation(() => undefined);
      stage(WEBHOOK_IP_RATE_LIMIT_PER_MIN + 1, 1);
      await expect(guard.canActivate(makeCtx('t1'))).rejects.toBeInstanceOf(HttpException);
      expect(spy).toHaveBeenCalledWith(1);
      spy.mockRestore();
    });
  });

  it('rejects when triggerId param is missing (defense-in-depth)', async () => {
    await expect(guard.canActivate(makeCtx(''))).rejects.toBeInstanceOf(HttpException);
  });
});
