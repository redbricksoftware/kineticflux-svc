import { createHash } from 'node:crypto';
import { ExecutionContext, HttpException } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { WebhookRateLimitGuard, WEBHOOK_RATE_LIMIT_PER_MIN, WEBHOOK_IP_RATE_LIMIT_PER_MIN, IN_PROCESS_MAP_MAX, bucketKeyForIp } from './webhook-rate-limit.guard.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';

const WINDOW_MS = 60_000; // fixed window (WINDOW_SECONDS * 1000); mirrors the guard.

/** A trigger id as svc makes them, the same one for the same name. */
function idOf(name: string): string {
  const h = createHash('sha256').update(name).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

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

/** Typed accessor for the private in-process fallback maps + increment methods. */
interface GuardInternals {
  inProcessWindows: Map<string, { count: number; windowStart: number }>;
  inProcessIpWindows: Map<string, { count: number; windowStart: number }>;
  inProcessIncrement(triggerId: string, now?: number): number;
  inProcessIpIncrement(bucket: string, now?: number): number;
}
function internals(g: WebhookRateLimitGuard): GuardInternals {
  return g as unknown as GuardInternals;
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

  it('does not count a request again whose address was counted before its body was read', async () => {
    stage(1, 1);
    const ctx = makeCtx(idOf('t1'));
    const other = new WebhookRateLimitGuard(redis as unknown as Redis);
    await other.countAddress(ctx.switchToHttp().getRequest());
    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect((redis.eval.mock.calls as unknown[][]).filter((call) => isIpKey(call[2]))).toHaveLength(1);
  });

  it('says when to come back', async () => {
    stage(WEBHOOK_IP_RATE_LIMIT_PER_MIN + 1, 1);
    await expect(guard.countAddress({ ip: '10.0.0.1' })).rejects.toMatchObject({ status: 429, response: { retryAfterSeconds: 60 } });
  });

  describe('per-trigger functional cap', () => {
    it('allows the first request (count = 1, below cap)', async () => {
      stage(1, 1);
      await expect(guard.canActivate(makeCtx(idOf('t1')))).resolves.toBe(true);
      expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('INCR'), 1, `kf:wh:trigger:${idOf('t1')}:rl`, '60');
    });

    it('allows a request within the cap', async () => {
      stage(1, WEBHOOK_RATE_LIMIT_PER_MIN);
      await expect(guard.canActivate(makeCtx(idOf('t1')))).resolves.toBe(true);
    });

    it('blocks past the per-minute per-trigger cap', async () => {
      stage(1, WEBHOOK_RATE_LIMIT_PER_MIN + 1);
      await expect(guard.canActivate(makeCtx(idOf('t1')))).rejects.toBeInstanceOf(HttpException);
    });

    it('allows the first request after a Redis error on the TRIGGER check (degrades to in-process counter)', async () => {
      // IP check passes; trigger check errors → fail-open to in-process counter.
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.resolve(1) : Promise.reject(new Error('redis down'))));
      await expect(guard.canActivate(makeCtx(idOf('t1')))).resolves.toBe(true);
    });

    it('STILL enforces the trigger cap via the in-process fallback when Redis keeps erroring on the trigger check', async () => {
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.resolve(1) : Promise.reject(new Error('redis down'))));
      for (let i = 0; i < WEBHOOK_RATE_LIMIT_PER_MIN; i++) {
        await expect(guard.canActivate(makeCtx(idOf('t-flood')))).resolves.toBe(true);
      }
      await expect(guard.canActivate(makeCtx(idOf('t-flood')))).rejects.toBeInstanceOf(HttpException);
    });

    it('in-process fallback is keyed per-trigger (one flooded trigger does not block another)', async () => {
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.resolve(1) : Promise.reject(new Error('redis down'))));
      for (let i = 0; i < WEBHOOK_RATE_LIMIT_PER_MIN + 5; i++) {
        await guard.canActivate(makeCtx(idOf('t-noisy'))).catch(() => undefined);
      }
      await expect(guard.canActivate(makeCtx(idOf('t-quiet')))).resolves.toBe(true);
    });
  });

  describe('per-source-IP abuse cap (svc-flows-runs-4)', () => {
    it('allows a request within the IP cap', async () => {
      stage(WEBHOOK_IP_RATE_LIMIT_PER_MIN, 1);
      await expect(guard.canActivate(makeCtx(idOf('t1')))).resolves.toBe(true);
    });

    it('blocks (429) past the per-IP cap even when the per-trigger cap is fine', async () => {
      stage(WEBHOOK_IP_RATE_LIMIT_PER_MIN + 1, 1);
      await expect(guard.canActivate(makeCtx(idOf('t1')))).rejects.toBeInstanceOf(HttpException);
    });

    it('keys the IP bucket by the request IP', async () => {
      stage(1, 1);
      await guard.canActivate(makeCtx(idOf('t1'), '198.51.100.42'));
      expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('INCR'), 1, 'kf:wh:ip:198.51.100.42:rl', '60');
    });

    it('checks the IP layer BEFORE the trigger layer (flood is rejected without touching the trigger counter)', async () => {
      // IP over cap → reject; the trigger eval must never run.
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => {
        if (isIpKey(key)) return Promise.resolve(WEBHOOK_IP_RATE_LIMIT_PER_MIN + 1);
        throw new Error('trigger eval should not be reached when IP cap is exceeded');
      });
      await expect(guard.canActivate(makeCtx(idOf('t1')))).rejects.toBeInstanceOf(HttpException);
      const calls = redis.eval.mock.calls as unknown as unknown[][];
      const triggerCalls = calls.filter((c) => !isIpKey(c[2]));
      expect(triggerCalls).toHaveLength(0);
    });
  });

  // webhookratel-1-1: the IP layer used to fail CLOSED (429) on ANY Redis error,
  // which — because it runs FIRST — hard-429'd every legitimate webhook during a
  // Redis outage and made the per-trigger fallback dead code. It now degrades to a
  // coarse in-process per-replica counter, mirroring the per-trigger layer.
  describe('per-IP degraded fallback on a Redis outage (webhookratel-1-1)', () => {
    function stageFullOutage(): void {
      // BOTH the IP eval and the trigger eval reject → full Redis outage.
      redis.eval.mockImplementation(() => Promise.reject(new Error('redis down')));
    }

    it('degrades (does NOT hard-429) on a Redis error during the IP check for a single request', async () => {
      // IP check errors; trigger check resolves fine → must still pass (degraded).
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.reject(new Error('redis down')) : Promise.resolve(1)));
      await expect(guard.canActivate(makeCtx(idOf('t1')))).resolves.toBe(true);
    });

    it('does NOT 429 a legitimate webhook during a FULL Redis outage (both layers degrade)', async () => {
      stageFullOutage();
      await expect(guard.canActivate(makeCtx(idOf('t1'), '203.0.113.99'))).resolves.toBe(true);
    });

    it('STILL caps per-IP abuse via the in-process fallback during a full Redis outage', async () => {
      stageFullOutage();
      const ip = '203.0.113.50';
      // Distinct triggerIds so the per-trigger cap (60) never fires first — only
      // the per-IP cap (300) governs. The Nth+1 request from the same IP is 429'd.
      for (let i = 0; i < WEBHOOK_IP_RATE_LIMIT_PER_MIN; i++) {
        await expect(guard.canActivate(makeCtx(idOf(`t-${i}`), ip))).resolves.toBe(true);
      }
      await expect(guard.canActivate(makeCtx(idOf('t-final'), ip))).rejects.toBeInstanceOf(HttpException);
    });

    it('increments webhookIpRlRedisError (degraded metric) on the IP-path Redis error', async () => {
      const spy = jest.spyOn(KFMetrics.webhookIpRlRedisError, 'add').mockImplementation(() => undefined);
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.reject(new Error('redis down')) : Promise.resolve(1)));
      await expect(guard.canActivate(makeCtx(idOf('t1')))).resolves.toBe(true);
      expect(spy).toHaveBeenCalledWith(1);
      spy.mockRestore();
    });
  });

  // webhookratel-1-2: keying the per-IP bucket on the FULL IPv6 address lets one
  // client rotate through its /64 (2^64 addresses) for a fresh bucket per request.
  describe('IPv6 /64 bucket normalization (webhookratel-1-2)', () => {
    it('collapses two IPv6 addresses in the SAME /64 to the same bucket key', () => {
      const a = bucketKeyForIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
      const b = bucketKeyForIp('2001:db8:1:2:1111:2222:3333:4444');
      expect(a).toBe(b);
      expect(a).toBe('2001:db8:1:2:0:0:0:0'); // pinned /64 network form
    });

    it('keeps two IPv6 addresses in DIFFERENT /64s in different buckets', () => {
      expect(bucketKeyForIp('2001:db8:1:2::1')).not.toBe(bucketKeyForIp('2001:db8:1:3::1'));
    });

    it('leaves an IPv4 address unchanged', () => {
      expect(bucketKeyForIp('198.51.100.42')).toBe('198.51.100.42');
    });

    it('normalizes an IPv4-mapped IPv6 address to its IPv4 form', () => {
      expect(bucketKeyForIp('::ffff:198.51.100.42')).toBe('198.51.100.42');
    });

    it('passes an unparseable value through unchanged (the "unknown" sentinel)', () => {
      expect(bucketKeyForIp('unknown')).toBe('unknown');
    });

    it('keys the Redis IP bucket by the /64 for an IPv6 client (guard integration)', async () => {
      stage(1, 1);
      await guard.canActivate(makeCtx(idOf('t1'), '2001:db8:1:2:dead:beef:0:1'));
      expect(redis.eval).toHaveBeenCalledWith(expect.stringContaining('INCR'), 1, 'kf:wh:ip:2001:db8:1:2:0:0:0:0:rl', '60');
    });
  });

  // webhookratel-1-3 / 1-4: the in-process fallback maps' DoS defences (map-max
  // reject, window-expiry reset) and the expired-window sweep had zero coverage.
  describe('in-process fallback window + map-size defences (webhookratel-1-3/1-4)', () => {
    it('resets the count when the prior window has expired (injectable now) — per-trigger map', () => {
      const g = internals(guard);
      const t0 = 1_000_000;
      expect(g.inProcessIncrement('t-win', t0)).toBe(1);
      expect(g.inProcessIncrement('t-win', t0 + 1_000)).toBe(2); // same window → increments
      expect(g.inProcessIncrement('t-win', t0 + WINDOW_MS)).toBe(1); // window elapsed → reset to 1
    });

    it('resets the count when the prior window has expired (injectable now) — per-IP map', () => {
      const g = internals(guard);
      const t0 = 2_000_000;
      expect(g.inProcessIpIncrement('ip-win', t0)).toBe(1);
      expect(g.inProcessIpIncrement('ip-win', t0 + WINDOW_MS)).toBe(1); // reset
    });

    it('rejects a NEW triggerId (cap+1) once the per-trigger map is full of ACTIVE windows', () => {
      const g = internals(guard);
      const now = 5_000_000;
      for (let i = 0; i < IN_PROCESS_MAP_MAX; i++) {
        g.inProcessWindows.set(`t-fill-${i}`, { count: 1, windowStart: now });
      }
      expect(g.inProcessWindows.size).toBe(IN_PROCESS_MAP_MAX);
      // Genuinely new key with the map full of live windows → conservative reject.
      expect(g.inProcessIncrement('t-new', now)).toBe(WEBHOOK_RATE_LIMIT_PER_MIN + 1);
      expect(g.inProcessWindows.size).toBe(IN_PROCESS_MAP_MAX); // did NOT grow
    });

    it('rejects a NEW IP bucket (cap+1) once the per-IP map is full of ACTIVE windows', () => {
      const g = internals(guard);
      const now = 5_000_000;
      for (let i = 0; i < IN_PROCESS_MAP_MAX; i++) {
        g.inProcessIpWindows.set(`ip-fill-${i}`, { count: 1, windowStart: now });
      }
      expect(g.inProcessIpIncrement('ip-new', now)).toBe(WEBHOOK_IP_RATE_LIMIT_PER_MIN + 1);
      expect(g.inProcessIpWindows.size).toBe(IN_PROCESS_MAP_MAX);
    });

    it('SWEEPS expired windows before the full-map reject, admitting a new key (webhookratel-1-4)', () => {
      const g = internals(guard);
      const past = 1_000;
      // Fill the map to MAX with EXPIRED windows (stale outage residue).
      for (let i = 0; i < IN_PROCESS_MAP_MAX; i++) {
        g.inProcessWindows.set(`t-stale-${i}`, { count: 1, windowStart: past });
      }
      const now = past + WINDOW_MS + 1; // every stored window has elapsed
      // Without the sweep this new key would be locked out (cap+1). With it, it's admitted.
      expect(g.inProcessIncrement('t-fresh', now)).toBe(1);
      expect(g.inProcessWindows.size).toBeLessThan(IN_PROCESS_MAP_MAX); // stale entries reclaimed
    });

    it('SWEEPS expired windows before the full-map reject — per-IP map (webhookratel-1-4)', () => {
      const g = internals(guard);
      const past = 1_000;
      for (let i = 0; i < IN_PROCESS_MAP_MAX; i++) {
        g.inProcessIpWindows.set(`ip-stale-${i}`, { count: 1, windowStart: past });
      }
      const now = past + WINDOW_MS + 1;
      expect(g.inProcessIpIncrement('ip-fresh', now)).toBe(1);
      expect(g.inProcessIpWindows.size).toBeLessThan(IN_PROCESS_MAP_MAX);
    });
  });

  describe('fail-open / degraded observability metrics (svc-flows-runs-12 / -4)', () => {
    it('increments webhookRlFailOpen when the per-trigger Redis check errors (fail-open path)', async () => {
      const spy = jest.spyOn(KFMetrics.webhookRlFailOpen, 'add').mockImplementation(() => undefined);
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.resolve(1) : Promise.reject(new Error('redis down'))));
      await guard.canActivate(makeCtx(idOf('t1')));
      expect(spy).toHaveBeenCalledWith(1);
      spy.mockRestore();
    });

    it('increments webhookIpRlRedisError and DEGRADES (does not fail closed) when the IP Redis check errors', async () => {
      const spy = jest.spyOn(KFMetrics.webhookIpRlRedisError, 'add').mockImplementation(() => undefined);
      redis.eval.mockImplementation((_lua: string, _n: number, key: string) => (isIpKey(key) ? Promise.reject(new Error('redis down')) : Promise.resolve(1)));
      await expect(guard.canActivate(makeCtx(idOf('t1')))).resolves.toBe(true);
      expect(spy).toHaveBeenCalledWith(1);
      spy.mockRestore();
    });

    it('increments webhookIpRlExceeded when the IP cap is exceeded', async () => {
      const spy = jest.spyOn(KFMetrics.webhookIpRlExceeded, 'add').mockImplementation(() => undefined);
      stage(WEBHOOK_IP_RATE_LIMIT_PER_MIN + 1, 1);
      await expect(guard.canActivate(makeCtx(idOf('t1')))).rejects.toBeInstanceOf(HttpException);
      expect(spy).toHaveBeenCalledWith(1);
      spy.mockRestore();
    });

    it('increments webhookTriggerRlExceeded when the per-trigger cap is exceeded (webhookratel-1-5)', async () => {
      const spy = jest.spyOn(KFMetrics.webhookTriggerRlExceeded, 'add').mockImplementation(() => undefined);
      stage(1, WEBHOOK_RATE_LIMIT_PER_MIN + 1);
      await expect(guard.canActivate(makeCtx(idOf('t1')))).rejects.toBeInstanceOf(HttpException);
      expect(spy).toHaveBeenCalledWith(1);
      spy.mockRestore();
    });
  });

  it('rejects when triggerId param is missing (defense-in-depth)', async () => {
    await expect(guard.canActivate(makeCtx(''))).rejects.toBeInstanceOf(HttpException);
  });

  // The guard runs before ParseUUIDPipe, so the id in the address is any text. It once named the counter
  // of another sender's address, and 300 requests without a login blocked that sender. (svc-990-01)
  it.each(['ip:203.0.113.9', 'replay:x', 'not-a-uuid'])('counts a request for the trigger "%s" for its sender only, and refuses it', async (triggerId) => {
    stage(1, 1);
    await expect(guard.canActivate(makeCtx(triggerId, '198.51.100.1'))).rejects.toMatchObject({ status: 400, response: { error: 'bad_request' } });
    expect(redis.eval.mock.calls.map((call: unknown[]) => call[2])).toEqual(['kf:wh:ip:198.51.100.1:rl']);
  });

  it('counts one trigger once, however its id is written', async () => {
    stage(1, 1);
    await guard.canActivate(makeCtx(idOf('t1').toUpperCase()));
    expect(redis.eval).toHaveBeenLastCalledWith(expect.anything(), 1, `kf:wh:trigger:${idOf('t1')}:rl`, '60');
  });
});
