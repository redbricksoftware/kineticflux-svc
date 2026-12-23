import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { RedisUnavailableException } from '../../shared/errors/infraUnavailable.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { reserveOrgTokenBucket, reserveUpToOrgTokenBucket } from '../../shared/rateLimit/orgTokenBucket.js';

/**
 * Per-org run-enqueue rate cap (XC-dos-limits-F3, extended by SVC-SEC-049/208).
 *
 * Was a plain `Number(process.env...)`, which fails OPEN on a malformed value
 * (`Number('abc')` -> NaN, and `count > NaN` is always false — the guard would
 * silently stop enforcing the cap it exists to provide). Upgraded to
 * `requirePosIntEnv` (fail-CLOSED on a bad value: refuses to boot) to match
 * this guard's own documented fail-closed posture.
 */
export const ORG_RUN_RATE_LIMIT_PER_MIN = requirePosIntEnv('ORG_RUN_RATE_LIMIT_PER_MIN', process.env.ORG_RUN_RATE_LIMIT_PER_MIN, 60);
const WINDOW_SECONDS = 60;

const keyOf = (organizationId: string): string => `kf:run:org:${organizationId}:rl`;
const tooManyRuns = (): HttpException => new HttpException({ error: 'too_many_requests', code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' }, HttpStatus.TOO_MANY_REQUESTS);

/**
 * RESERVES `weight` tokens from the org's shared run-enqueue bucket
 * (`kf:run:org:<orgId>:rl`), throwing 429 `ORG_RUN_RATE_LIMIT_EXCEEDED` — and
 * debiting NOTHING — when the weight does not fit under
 * `ORG_RUN_RATE_LIMIT_PER_MIN`.
 *
 * Reserve, not debit-then-check: a weighted caller that debits first poisons
 * the bucket for the whole window. A `rerun-failed` resolving 500 rows against
 * a 60/min cap used to apply all 500 tokens and only then throw — nothing was
 * rerun, yet the bucket sat far over the cap, so every subsequent run creation
 * for that org (including a plain `POST .../runs` through
 * `OrgRunRateLimitGuard`) 429'd until the window rolled. Any caller holding
 * FLOW_EXECUTE could trigger that deliberately, and a user recovering from a
 * large outage hit it by accident. A rejected call now leaves the bucket
 * untouched, so unrelated single-run creation keeps working.
 *
 * A `weight` above the cap can never be admitted at any fill level — see
 * `reserveOrgTokenBucket`. That is the cap holding; the bulk reruns take what
 * is left with {@link debitOrgRunsUpTo}.
 *
 * `weight` is the number of runs THIS call is about to create — 1 for every
 * single-run entry point (runFlow, runVertex, single rerun, partial-run) and
 * N for a bulk call (rerunBulk/rerunFailed, weighted by the actual number of
 * runs the call resolves to re-enqueue). Weighting at the point where N is
 * known — rather than only at a route-level guard, which cannot know N for
 * rerunFailed until its DB query resolves — is what closes SVC-SEC-208's
 * "bypass by pivoting to a bulk route" gap: a single rerun-failed call
 * resolving 500 rows debits 500 tokens against the same 60/min bucket a lone
 * runFlow call would use one token from, instead of costing the same single
 * token as any other HTTP call.
 *
 * Fail-CLOSED on a Redis error, same rationale as the original guard: this is
 * an abuse-prevention floor, and losing it while Redis is already degraded
 * would let a flood worsen exactly when the system is least able to absorb
 * it. The answer is 503, not 429: nobody exceeded a limit (svc-916-01).
 */
export async function debitOrgRunRateLimit(redis: Redis, organizationId: string, weight: number, logger: Logger): Promise<void> {
  if (weight <= 0) return;

  const key = keyOf(organizationId);
  let reservation: { allowed: boolean; count: number };
  try {
    reservation = await reserveOrgTokenBucket(redis, key, weight, WINDOW_SECONDS, ORG_RUN_RATE_LIMIT_PER_MIN);
  } catch (err) {
    logger.warn(`org run rate limit redis error (orgId=${organizationId}, weight=${weight}) — failing closed (503): ${(err as Error).message}`);
    throw new RedisUnavailableException(err);
  }

  if (!reservation.allowed) {
    logger.warn(`org run rate limit exceeded orgId=${organizationId} count=${reservation.count} weight=${weight} limit=${ORG_RUN_RATE_LIMIT_PER_MIN}`);
    throw tooManyRuns();
  }
}

/**
 * For a request that can start a part of its runs (D88): reserves as many of `most` as are left in this
 * minute, and says how many. 429 when none is left, 503 without Redis, as above.
 */
export async function debitOrgRunsUpTo(redis: Redis, organizationId: string, most: number, logger: Logger): Promise<number> {
  if (most <= 0) return 0;
  let taken: number;
  try {
    taken = await reserveUpToOrgTokenBucket(redis, keyOf(organizationId), most, WINDOW_SECONDS, ORG_RUN_RATE_LIMIT_PER_MIN);
  } catch (err) {
    logger.warn(`org run rate limit redis error (orgId=${organizationId}, most=${most}) — failing closed (503): ${(err as Error).message}`);
    throw new RedisUnavailableException(err);
  }
  if (taken <= 0) throw tooManyRuns();
  return taken;
}
