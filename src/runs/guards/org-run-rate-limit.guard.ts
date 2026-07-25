import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * Per-org run-enqueue rate limit guard (XC-dos-limits-F3).
 *
 * SECURITY: POST /organizations/:orgId/flows/:flowId/runs has no per-org run
 * rate cap — an authenticated FLOW_EXECUTE holder can enqueue ~300 runs/min
 * from the global throttle (keyed on IP, not orgId). Runs are cheap to enqueue
 * but create BullMQ jobs that pile up in Redis memory and starve other tenants.
 * Non-AI flows bypass the budget gate entirely.
 *
 * This guard adds a Redis INCR+EXPIRE token-bucket keyed on organizationId
 * (extracted from the route :orgId param), limiting enqueue depth before any
 * DB or queue work runs. Default: 60 enqueues/min/org (configurable via
 * ORG_RUN_RATE_LIMIT_PER_MIN).
 *
 * Fail-CLOSED on Redis error: this is an abuse-prevention cap. Losing it
 * during a Redis blip lets a single org flood the queue unchecked while Redis
 * is already degraded — exactly the wrong time to remove the floor.
 *
 * `req.params.orgId` is trusted here because the route requires a JWT
 * (AccessTokenGuard) and PermissionsRESTGuard enforces org membership before
 * this guard is consulted (guards run in declaration order).
 */

// Number(env)-fail-open sweep: a malformed value silently resolved to NaN,
// making `count > NaN` always false — this per-org abuse cap would be
// silently DISABLED rather than surfacing the misconfiguration.
export const ORG_RUN_RATE_LIMIT_PER_MIN = requirePosIntEnv('ORG_RUN_RATE_LIMIT_PER_MIN', process.env.ORG_RUN_RATE_LIMIT_PER_MIN, 60);
const WINDOW_SECONDS = 60;

// Atomic INCR + first-write EXPIRE in one round-trip.
const INCR_EXPIRE_LUA = `local c = redis.call('INCR', KEYS[1])
if c == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return c`;

@Injectable()
export class OrgRunRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(OrgRunRateLimitGuard.name);

  constructor(@Inject(IB_REDIS_CLIENT) private readonly redis: Redis) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<{ params?: { orgId?: string } }>();
    const orgId = req.params?.orgId;
    if (!orgId || typeof orgId !== 'string') {
      // Belt-and-braces: ParseUUIDPipe validates further, but guards run before
      // pipes, so a missing orgId is a bad request we reject cheaply.
      throw new HttpException({ error: 'bad_request' }, HttpStatus.BAD_REQUEST);
    }

    const key = `kf:run:org:${orgId}:rl`;
    let count: number;
    try {
      const result = await this.redis.eval(INCR_EXPIRE_LUA, 1, key, String(WINDOW_SECONDS));
      count = result as number;
    } catch (err) {
      // Fail CLOSED: a Redis error means the queue may already be under stress.
      // Removing the cap here would let a flood worsen the situation.
      this.logger.warn(`org run rate limit redis error (orgId=${orgId}) — failing closed (429): ${(err as Error).message}`);
      throw new HttpException({ error: 'too_many_requests', code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' }, HttpStatus.TOO_MANY_REQUESTS);
    }

    if (count > ORG_RUN_RATE_LIMIT_PER_MIN) {
      this.logger.warn(`org run rate limit exceeded orgId=${orgId} count=${count} limit=${ORG_RUN_RATE_LIMIT_PER_MIN}`);
      throw new HttpException({ error: 'too_many_requests', code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
