import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { debitOrgTokenBucket } from '../../shared/rateLimit/orgTokenBucket.js';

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

/**
 * Debits `weight` tokens from the org's shared run-enqueue bucket
 * (`kf:run:org:<orgId>:rl`) and throws 429 `ORG_RUN_RATE_LIMIT_EXCEEDED` if
 * the post-debit count exceeds `ORG_RUN_RATE_LIMIT_PER_MIN`.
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
 * it.
 */
export async function debitOrgRunRateLimit(redis: Redis, organizationId: string, weight: number, logger: Logger): Promise<void> {
  if (weight <= 0) return;

  const key = `kf:run:org:${organizationId}:rl`;
  let count: number;
  try {
    count = await debitOrgTokenBucket(redis, key, weight, WINDOW_SECONDS);
  } catch (err) {
    logger.warn(`org run rate limit redis error (orgId=${organizationId}, weight=${weight}) — failing closed (429): ${(err as Error).message}`);
    throw new HttpException({ error: 'too_many_requests', code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' }, HttpStatus.TOO_MANY_REQUESTS);
  }

  if (count > ORG_RUN_RATE_LIMIT_PER_MIN) {
    logger.warn(`org run rate limit exceeded orgId=${organizationId} count=${count} weight=${weight} limit=${ORG_RUN_RATE_LIMIT_PER_MIN}`);
    throw new HttpException({ error: 'too_many_requests', code: 'ORG_RUN_RATE_LIMIT_EXCEEDED' }, HttpStatus.TOO_MANY_REQUESTS);
  }
}
