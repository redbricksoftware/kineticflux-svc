import { requirePosIntEnv } from '../../../shared/config/requirePosIntEnv.js';

/**
 * Redis key prefix for the per-connector-instance credential-materialisation
 * lease.
 *
 * Env-overridable per the workspace rule that no Redis key is a bare literal
 * (`feedback_redis-key-constants-never-hardcoded`), which also lets a dev box
 * sharing one Redis with a colleague isolate its traffic.
 */
export const CONNECTOR_REFRESH_LEASE_KEY_PREFIX = process.env['KF_CONNECTOR_REFRESH_LEASE_KEY_PREFIX'] ?? 'kf:connector-instance:refresh-lease:';

/**
 * The lease is keyed on the SecretRef: that is what every concurrent resolve reads,
 * refreshes and writes back, and several connector instances can share one.
 */
export function connectorRefreshLeaseKey(secretRefId: string): string {
  return `${CONNECTOR_REFRESH_LEASE_KEY_PREFIX}${secretRefId}`;
}

/**
 * THE ORDERING INVARIANT THIS FILE EXISTS TO HOLD
 * ==============================================
 *
 *     LEASE_TTL_MS  <  WAIT_BUDGET_MS  <  SMALLEST_CLIENT_TIMEOUT_MS
 *
 *  - **Budget > TTL.** A waiter must still be waiting when a CRASHED holder's lease
 *    expires, because expiry is the only recovery from a crash.
 *
 *  - **Budget < the runner's patience.** A runner that hangs up first has only a network
 *    error; one that gets an answer knows that it can try again (svc-030-01).
 *
 * A waiter that gives up never goes on without the lease: the holder may be in the middle
 * of redeeming a refresh token that can be used once.
 *
 * The TTL may be shorter than a mint: the holder renews its lease three times per
 * TTL for as long as it works. So the TTL is only how long a run waits after a crash.
 */

/** How long the agent waits for an answer; the worker waits 30 s (runner: `cloud-client.ts`, `svcInternalAgent.ts`). */
export const SMALLEST_CLIENT_TIMEOUT_MS = 15_000;

/**
 * The longest a single vendor token mint may run before its own
 * `AbortSignal.timeout` fires.
 *
 * Mirrors the 30 s used by every token service under
 * `src/connectors/services/*Token.service.ts` (27 literal call sites plus
 * yotpo's env-overridable `YOTPO_TOKEN_MINT_TIMEOUT_MS`, same default). It is
 * duplicated here rather than imported because it is an ANCHOR, not a
 * dependency: this file needs the ceiling across ALL vendors, and importing one
 * service's constant would silently under-state it the moment another vendor
 * differs.
 *
 * RAISE THIS FIRST if any vendor's mint timeout is ever raised — including via
 * `YOTPO_TOKEN_MINT_TIMEOUT_MS`: the holder of the lease stops renewing it soon after.
 */
export const CONNECTOR_TOKEN_MINT_TIMEOUT_MS = requirePosIntEnv('CONNECTOR_TOKEN_MINT_TIMEOUT_MS', process.env['CONNECTOR_TOKEN_MINT_TIMEOUT_MS'], 30_000);

/** Headroom over the mint timeout for the Vault read + write-back (with its retries) either side of it. */
const LEASE_HOLD_MARGIN_MS = 10_000;

/** How long a holder may go on renewing its lease; work that hangs longer loses it. */
export const CONNECTOR_REFRESH_LEASE_HOLD_LIMIT_MS = CONNECTOR_TOKEN_MINT_TIMEOUT_MS + LEASE_HOLD_MARGIN_MS;

/**
 * How long the lease outlives a holder that no longer renews it, in milliseconds: what
 * the next run waits after a crash. Long enough to survive a pause of the event loop.
 */
export const CONNECTOR_REFRESH_LEASE_TTL_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_TTL_MS', process.env['CONNECTOR_REFRESH_LEASE_TTL_MS'], 9_000);

/** How long a run waits for the lease before it is told to try again, in milliseconds. */
export const CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS', process.env['CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS'], 12_000);

/** Refuses to boot with a wrong combination: both values can be overridden independently. */
export function assertLeaseOrderingInvariant(leaseTtlMs: number, waitBudgetMs: number): void {
  if (waitBudgetMs <= leaseTtlMs) {
    throw new Error(`Invalid connector refresh-lease config: CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS=${waitBudgetMs} must be GREATER than CONNECTOR_REFRESH_LEASE_TTL_MS=${leaseTtlMs}. ` + `Otherwise every run that waits for a crashed server fails.`);
  }
  if (waitBudgetMs >= SMALLEST_CLIENT_TIMEOUT_MS) {
    throw new Error(
      `Invalid connector refresh-lease config: CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS=${waitBudgetMs} must be LESS than ${SMALLEST_CLIENT_TIMEOUT_MS}, how long an agent waits for an answer. ` + `Otherwise it hangs up before it is told to try again.`,
    );
  }
}

assertLeaseOrderingInvariant(CONNECTOR_REFRESH_LEASE_TTL_MS, CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS);

/** First retry delay; doubles up to {@link CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS}. */
export const CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS', process.env['CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS'], 50);

/**
 * Ceiling on the backoff between acquisition attempts. Keeps a waiter's
 * worst-case idle time after the holder finishes to half a second, so the lease
 * adds latency measured against the refresh it is serialising, not against the
 * poll interval.
 */
export const CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS', process.env['CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS'], 500);

/**
 * How long the edit of a person waits, which goes before the runs that come later: until a holder that hangs has lost
 * the lease (svc-1016-05). A browser is more patient than a runner.
 */
export const CONNECTOR_REFRESH_LEASE_EDIT_WAIT_MS = CONNECTOR_REFRESH_LEASE_HOLD_LIMIT_MS + CONNECTOR_REFRESH_LEASE_TTL_MS;

/** For how long an edit keeps its place, which it takes again at each attempt. Of an edit that is gone nobody waits longer. */
export const CONNECTOR_REFRESH_LEASE_EDIT_MARK_MS = CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS * 4;
