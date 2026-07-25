import { CanActivate, ExecutionContext, HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { debitOrgRunRateLimit } from './org-run-rate-limit.util.js';

// Re-exported so existing importers (org-run-rate-limit.guard.spec.ts,
// flowExecution/runs/flowPartialRun controller specs) keep working unchanged
// — the constant's home moved to org-run-rate-limit.util.ts alongside the
// debit logic that actually enforces it. (REBASE NOTE: origin/main's W2.1
// numeric-env sweep independently upgraded this same knob's
// `Number(...)` -> `requirePosIntEnv(...)` inline in this file. That upgrade
// is superseded by — and now lives only in — org-run-rate-limit.util.ts, so
// there is exactly ONE requirePosIntEnv parse of ORG_RUN_RATE_LIMIT_PER_MIN
// post-rebase, not two.)
export { ORG_RUN_RATE_LIMIT_PER_MIN } from './org-run-rate-limit.util.js';

/**
 * Per-org run-enqueue rate limit guard (XC-dos-limits-F3).
 *
 * SECURITY: POST /organizations/:orgId/flows/:flowId/runs has no per-org run
 * rate cap — an authenticated FLOW_EXECUTE holder can enqueue ~300 runs/min
 * from the global throttle (keyed on IP, not orgId). Runs are cheap to enqueue
 * but create BullMQ jobs that pile up in Redis memory and starve other tenants.
 * Non-AI flows bypass the budget gate entirely.
 *
 * This guard debits ONE token from the org's shared run-enqueue bucket
 * (extracted from the route :orgId param), before any DB or queue work runs.
 * Default: 60 enqueues/min/org (configurable via ORG_RUN_RATE_LIMIT_PER_MIN).
 * The actual Redis INCRBY+EXPIRE mechanics and the fail-closed policy live in
 * `org-run-rate-limit.util.ts` (`debitOrgRunRateLimit`), shared with the
 * N-weighted debit `RunsBulkRerunService` performs for rerun-bulk/rerun-failed
 * (SVC-SEC-049/208) — this guard is just the single-weight (weight=1) HTTP
 * adapter for every OTHER run-creation route (runFlow, runVertex, single
 * rerun, partial-run).
 *
 * `req.params.orgId` is trusted here because the route requires a JWT
 * (AccessTokenGuard) and PermissionsRESTGuard enforces org membership before
 * this guard is consulted (guards run in declaration order).
 *
 * Do NOT also apply this guard to the bulk-rerun or rerun-failed routes —
 * RunsBulkRerunService already debits N tokens for those calls; stacking this
 * guard on top would double-debit (1 here + N there).
 */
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

    await debitOrgRunRateLimit(this.redis, orgId, 1, this.logger);
    return true;
  }
}
