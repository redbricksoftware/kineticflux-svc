import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';

export const WEBHOOK_RATE_LIMIT_PER_MIN = Number(process.env.WEBHOOK_RATE_LIMIT_PER_MIN ?? 60);
const WINDOW_SECONDS = 60;
const WINDOW_MS = WINDOW_SECONDS * 1000;

interface InProcessWindow {
  count: number;
  windowStart: number;
}

/**
 * Per-trigger Redis INCR+EXPIRE rate limiter for the unauthenticated webhook
 * ingress endpoint (POST /webhooks/:flowId/:triggerId).
 *
 * Decision: inline INCR+EXPIRE in svc rather than reusing runner/src/worker/rateLimit.ts.
 * That module is purpose-built for the connector rate-limit catalog (vendor + limitName +
 * Lua sliding-window scripts) and requires a CatalogReader — overkill for a simple
 * per-trigger HTTP counter.
 *
 * Degraded-mode policy (svc-auth-rbac-9 / THEME-FAILOPEN-RL): a Redis blip must
 * never turn webhooks into a hard outage, but it must ALSO not silently remove
 * the only per-trigger flood cap. On a Redis error we:
 *   1. emit the `kf.webhook_rate_limit.redis_failopen_total` metric (so a
 *      sustained outage is visible in dashboards / alertable), and
 *   2. fall back to a short-TTL IN-PROCESS counter that still enforces the cap
 *      per replica. This is per-replica (not cluster-global) and resets on pod
 *      restart — an acceptable degraded mode that keeps a coarse flood cap.
 *
 * The cap defaults to 60 req/min/triggerId and is overridable via
 * WEBHOOK_RATE_LIMIT_PER_MIN env.
 */
@Injectable()
export class WebhookRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(WebhookRateLimitGuard.name);

  // Per-replica fallback used only while Redis is unavailable. Evicted lazily
  // (a stale window is reset on the next access) so the map stays bounded to the
  // set of triggerIds seen within the current window.
  private readonly inProcessWindows = new Map<string, InProcessWindow>();

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ params?: { triggerId?: string } }>();
    const triggerId = req.params?.triggerId;
    if (!triggerId || typeof triggerId !== 'string') {
      // Belt-and-braces: ParseUUIDPipe at the controller will already have
      // rejected non-UUIDs, but guards run BEFORE pipes — so we still need
      // a basic shape check here.
      throw new HttpException({ error: 'bad_request' }, HttpStatus.BAD_REQUEST);
    }
    const key = `kf:wh:${triggerId}:rl`;
    let count: number;
    try {
      // Atomic increment-and-conditionally-set-TTL via a Lua script.
      // INCR + separate EXPIRE is non-atomic: if svc crashes between the two
      // commands the key lives forever (no TTL) and that triggerId is
      // permanently rate-limited.  The Lua approach runs both in a single
      // Redis round-trip and is atomic from Redis's perspective.
      const result = await this.redis.eval(
        `local c = redis.call('INCR', KEYS[1])
         if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
         return c`,
        1,
        key,
        String(WINDOW_SECONDS),
      );
      count = result as number;
    } catch (err) {
      // Redis unavailable: emit the fail-open metric and degrade to the
      // in-process per-replica counter rather than unconditionally allowing.
      KFMetrics.webhookRlFailOpen.add(1);
      this.logger.warn(`webhook rate limit redis error — falling back to in-process counter: ${(err as Error).message}`);
      count = this.inProcessIncrement(triggerId);
    }
    if (count > WEBHOOK_RATE_LIMIT_PER_MIN) {
      throw new HttpException({ error: 'too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }

  /**
   * Increment and return the per-replica count for this trigger in the current
   * fixed window. Starts a fresh window when none exists or the prior one has
   * expired. Used only on the Redis-error fallback path.
   */
  private inProcessIncrement(triggerId: string, now: number = Date.now()): number {
    const existing = this.inProcessWindows.get(triggerId);
    if (!existing || now - existing.windowStart >= WINDOW_MS) {
      this.inProcessWindows.set(triggerId, { count: 1, windowStart: now });
      return 1;
    }
    existing.count += 1;
    return existing.count;
  }
}
