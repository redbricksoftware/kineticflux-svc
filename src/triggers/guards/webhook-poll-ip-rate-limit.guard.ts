import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * Per-source-IP pre-auth rate limiter for the run-status polling endpoint
 * (GET /webhooks/:flowId/:triggerId/runs/:flowRunId).
 *
 * SECURITY (svc-35-F4): WebhookPollApiKeyGuard performs a Trigger DB lookup +
 * SecretRef DB lookup + Vault read on every request BEFORE authentication
 * succeeds — an unauthenticated caller can therefore amplify ~300 DB/Vault
 * operations per minute per IP via the global throttle alone. This guard caps
 * that amplification by rejecting unauthenticated IPs before any DB or Vault
 * work runs, mirroring the inbound webhook ingress two-layer design
 * (WebhookRateLimitGuard.enforceIpLimit → WebhookPollApiKeyGuard).
 *
 * Fail-CLOSED on Redis error: this guard is the abuse-prevention layer.
 * Allowing the request through during a Redis blip would remove the only pre-
 * auth cap in exactly the window an attacker would exploit. The per-trigger
 * rate-limit guard (WebhookPollRateLimitGuard) that runs AFTER auth continues
 * to be fail-OPEN (a blip must not kill polling for legitimate callers).
 *
 * Default cap: 300/min/IP (WEBHOOK_POLL_IP_RATE_LIMIT_PER_MIN env var).
 * `req.ip` is reliable: main.ts sets `trust proxy` (fail-closed in prod when
 * TRUST_PROXY is unset), so this reflects the real client behind the LB.
 */

// Number(env)-fail-open sweep: a malformed value silently resolved to NaN,
// making `count > NaN` always false — this abuse-prevention cap would be
// silently DISABLED rather than surfacing the misconfiguration.
export const WEBHOOK_POLL_IP_RATE_LIMIT_PER_MIN = requirePosIntEnv('WEBHOOK_POLL_IP_RATE_LIMIT_PER_MIN', process.env.WEBHOOK_POLL_IP_RATE_LIMIT_PER_MIN, 300);
const WINDOW_SECONDS = 60;

// Atomic INCR + first-write EXPIRE in one round-trip.
const INCR_EXPIRE_LUA = `local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return c`;

@Injectable()
export class WebhookPollIpRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(WebhookPollIpRateLimitGuard.name);

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ ip?: string }>();
    const ip = req.ip ?? 'unknown';
    const key = `kf:whpoll:ip:${ip}:rl`;

    let count: number;
    try {
      const result = await this.redis.eval(INCR_EXPIRE_LUA, 1, key, String(WINDOW_SECONDS));
      count = result as number;
    } catch (err) {
      // Fail CLOSED: the IP cap is the abuse barrier. Removing it during a Redis
      // blip exposes the unauthenticated DB/Vault amplification vector. Emit a
      // metric so a sustained outage is alertable.
      KFMetrics.webhookPollIpRlRedisError.add(1);
      this.logger.warn(`webhook poll IP rate limit redis error — failing closed (429): ${(err as Error).message}`);
      throw new HttpException({ error: 'too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
    }

    if (count > WEBHOOK_POLL_IP_RATE_LIMIT_PER_MIN) {
      KFMetrics.webhookPollIpRlExceeded.add(1);
      throw new HttpException({ error: 'too_many_requests' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
