import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { isUUID } from 'class-validator';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

// Number(env)-fail-open sweep: a malformed value silently resolved to NaN,
// making `count > NaN` always false — the cap would be silently DISABLED
// rather than surfacing the misconfiguration. Refuse to boot instead.
export const WEBHOOK_POLL_RATE_LIMIT_PER_MIN = requirePosIntEnv('WEBHOOK_POLL_RATE_LIMIT_PER_MIN', process.env.WEBHOOK_POLL_RATE_LIMIT_PER_MIN, 120);
const WINDOW_SECONDS = 60;

/**
 * Per-trigger Redis INCR+EXPIRE rate limiter for the run-status polling endpoint
 * (GET /webhooks/:flowId/:triggerId/runs/:flowRunId).
 *
 * Separate Redis key namespace and counter from WebhookRateLimitGuard so polling
 * traffic does not consume the inbound POST budget (or vice versa). Default cap
 * is higher (120 req/min vs 60) because polling is the dominant pattern: a
 * single run can be polled dozens of times before terminating, while POST is
 * one hit per run.
 *
 * Fail-open on Redis error: a Redis blip must not turn polling into a hard
 * outage. WARN-log and allow the request through. Same policy as the inbound
 * webhook rate limiter.
 */
@Injectable()
export class WebhookPollRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(WebhookPollRateLimitGuard.name);

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ params?: { triggerId?: string } }>();
    // Guards run before ParseUUIDPipe, so the id is any text. See WebhookRateLimitGuard. (svc-990-01)
    if (!isUUID(req.params?.triggerId)) throw new HttpException({ error: 'bad_request' }, HttpStatus.BAD_REQUEST);
    const key = `kf:whpoll:trigger:${(req.params!.triggerId as string).toLowerCase()}:rl`;
    let count: number;
    try {
      // Atomic increment-and-conditionally-set-TTL via a Lua script.
      // See WebhookRateLimitGuard for the same rationale: INCR + EXPIRE is
      // non-atomic and can leave a keyspace entry without a TTL on a crash.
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
      this.logger.warn(`webhook poll rate limit redis error: ${(err as Error).message}`);
      return true;
    }
    if (count > WEBHOOK_POLL_RATE_LIMIT_PER_MIN) {
      throw new HttpException({ error: 'too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
