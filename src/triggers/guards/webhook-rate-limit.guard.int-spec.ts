/**
 * Integration tests (real Redis testcontainer) for WebhookRateLimitGuard.
 *
 * The unit spec mocks `redis.eval`, so it pins the call shape but never the real
 * INCR+EXPIRE Lua nor the real key sharing. A real Redis is the only thing that
 * can prove:
 *   - the Lua path actually increments AND arms a TTL on the first write, and
 *     the cap is enforced against the real counter (not the mock's canned value);
 *   - the IPv6 /64 normalization (webhookratel-1-2) makes two addresses in the
 *     same /64 share ONE real Redis counter — the whole point of the fix;
 *   - a real ioredis error (not a hand-rolled mock rejection) degrades to the
 *     in-process fallback rather than hard-429-ing (webhookratel-1-1).
 *
 * Redis-only — run with KF_E2E_VAULT=skip so the int tier's Vault global-setup is
 * bypassed (this suite never boots AppModule).
 */
import { createHash } from 'node:crypto';
import { ExecutionContext, HttpException } from '@nestjs/common';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { WebhookRateLimitGuard, WEBHOOK_RATE_LIMIT_PER_MIN, WEBHOOK_IP_RATE_LIMIT_PER_MIN, bucketKeyForIp } from './webhook-rate-limit.guard.js';

/** A trigger id as svc makes them, the same one for the same name. */
function idOf(name: string): string {
  const h = createHash('sha256').update(name).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function makeCtx(triggerId: string, ip: string): ExecutionContext {
  const req = { params: { triggerId }, ip };
  return { switchToHttp: () => ({ getRequest: () => req }) } as unknown as ExecutionContext;
}

let container: StartedTestContainer;
let redis: Redis;
let guard: WebhookRateLimitGuard;

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  redis = new Redis({ host: container.getHost(), port: container.getMappedPort(6379), maxRetriesPerRequest: null });
}, 120_000);

afterAll(async () => {
  redis?.disconnect();
  await container?.stop();
});

beforeEach(async () => {
  await redis.flushall();
  guard = new WebhookRateLimitGuard(redis);
});

describe('real Lua INCR+EXPIRE path', () => {
  it('increments the per-trigger key and arms a window TTL on the first write', async () => {
    await expect(guard.canActivate(makeCtx(idOf('t-ttl'), '203.0.113.1'))).resolves.toBe(true);
    expect(await redis.get(`kf:wh:trigger:${idOf('t-ttl')}:rl`)).toBe('1');
    const ttl = await redis.ttl(`kf:wh:trigger:${idOf('t-ttl')}:rl`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
    // The IP key is armed the same way.
    expect(await redis.ttl('kf:wh:ip:203.0.113.1:rl')).toBeGreaterThan(0);
  });

  it('enforces the per-trigger cap against the real counter', async () => {
    const ip = '203.0.113.2';
    for (let i = 0; i < WEBHOOK_RATE_LIMIT_PER_MIN; i++) {
      await expect(guard.canActivate(makeCtx(idOf('t-cap'), ip))).resolves.toBe(true);
    }
    await expect(guard.canActivate(makeCtx(idOf('t-cap'), ip))).rejects.toBeInstanceOf(HttpException);
    // The rejecting request still INCR'd before the throw → real count is cap+1.
    expect(await redis.get(`kf:wh:trigger:${idOf('t-cap')}:rl`)).toBe(String(WEBHOOK_RATE_LIMIT_PER_MIN + 1));
  });

  it('enforces the per-source-IP cap against the real counter', async () => {
    const ip = '203.0.113.3';
    // Distinct triggerIds so the per-trigger cap never fires first.
    for (let i = 0; i < WEBHOOK_IP_RATE_LIMIT_PER_MIN; i++) {
      await expect(guard.canActivate(makeCtx(idOf(`t-ip-${i}`), ip))).resolves.toBe(true);
    }
    await expect(guard.canActivate(makeCtx(idOf('t-ip-final'), ip))).rejects.toBeInstanceOf(HttpException);
    expect(await redis.get(`kf:wh:ip:${ip}:rl`)).toBe(String(WEBHOOK_IP_RATE_LIMIT_PER_MIN + 1));
  });
});

describe('the id of a trigger in the address is any text (svc-990-01)', () => {
  it('cannot use up the limit of another sender', async () => {
    const victim = '203.0.113.9';
    for (let i = 0; i < WEBHOOK_IP_RATE_LIMIT_PER_MIN; i++) await guard.canActivate(makeCtx(`ip:${victim}`, '198.51.100.1')).catch(() => undefined);
    await expect(guard.canActivate(makeCtx(idOf('t-victim'), victim))).resolves.toBe(true);
  });
});

describe('IPv6 /64 bucket collapse against real Redis (webhookratel-1-2)', () => {
  it('makes two addresses in the same /64 share ONE real Redis counter', async () => {
    const bucket = bucketKeyForIp('2001:db8:1:2::1'); // '2001:db8:1:2:0:0:0:0'
    // Two DIFFERENT addresses inside the same /64, distinct triggerIds.
    await guard.canActivate(makeCtx(idOf('t-a'), '2001:db8:1:2:aaaa:0:0:1'));
    await guard.canActivate(makeCtx(idOf('t-b'), '2001:db8:1:2:bbbb:0:0:2'));
    // A pre-fix (full-address) key would have left each at 1; the /64 key holds 2.
    expect(await redis.get(`kf:wh:ip:${bucket}:rl`)).toBe('2');
  });

  it('keeps a different /64 in its own counter', async () => {
    await guard.canActivate(makeCtx(idOf('t-a'), '2001:db8:1:2:aaaa:0:0:1'));
    await guard.canActivate(makeCtx(idOf('t-c'), '2001:db8:1:3:0:0:0:9'));
    expect(await redis.get('kf:wh:ip:2001:db8:1:2:0:0:0:0:rl')).toBe('1');
    expect(await redis.get('kf:wh:ip:2001:db8:1:3:0:0:0:0:rl')).toBe('1');
  });
});

describe('degrade on a real ioredis error (webhookratel-1-1)', () => {
  it('falls back to the in-process counter (does NOT 429) when the client cannot reach Redis', async () => {
    // A real ioredis client that is not connected and rejects commands immediately
    // (offline queue disabled) — the guard must degrade, not hard-outage.
    const dead = new Redis({
      host: container.getHost(),
      port: container.getMappedPort(6379),
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      lazyConnect: true,
      retryStrategy: () => null,
    });
    const degradedGuard = new WebhookRateLimitGuard(dead);
    try {
      await expect(degradedGuard.canActivate(makeCtx(idOf('t-degraded'), '203.0.113.77'))).resolves.toBe(true);
    } finally {
      dead.disconnect();
    }
  });
});
