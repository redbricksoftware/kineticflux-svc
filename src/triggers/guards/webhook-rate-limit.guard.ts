import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

export const WEBHOOK_RATE_LIMIT_PER_MIN = Number(process.env.WEBHOOK_RATE_LIMIT_PER_MIN ?? 60);
const WINDOW_SECONDS = 60;

/**
 * Per-trigger Redis INCR+EXPIRE rate limiter for the unauthenticated webhook
 * ingress endpoint (POST /webhooks/:flowId/:triggerId).
 *
 * Decision: inline INCR+EXPIRE in svc rather than reusing runner/src/worker/rateLimit.ts.
 * That module is purpose-built for the connector rate-limit catalog (vendor + limitName +
 * Lua sliding-window scripts) and requires a CatalogReader — overkill for a simple
 * per-trigger HTTP counter.
 *
 * Fail-open policy: a Redis blip must never turn webhooks into a hard outage.
 * Any Redis error is logged at WARN and the request is allowed through.
 *
 * The cap defaults to 60 req/min/triggerId and is overridable via
 * WEBHOOK_RATE_LIMIT_PER_MIN env.
 */
@Injectable()
export class WebhookRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(WebhookRateLimitGuard.name);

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
      // Fail-open: a Redis blip must not turn webhooks into a hard outage.
      this.logger.warn(`webhook rate limit redis error: ${(err as Error).message}`);
      return true;
    }
    if (count > WEBHOOK_RATE_LIMIT_PER_MIN) {
      throw new HttpException({ error: 'too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
