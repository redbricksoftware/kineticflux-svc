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
 *     WAIT_BUDGET_MS  >  TOKEN_MINT_TIMEOUT_MS   and   WAIT_BUDGET_MS  >  LEASE_TTL_MS
 *
 *  - **Budget > mint timeout.** A slow-but-not-failing IdP keeps the holder busy for up
 *    to {@link CONNECTOR_TOKEN_MINT_TIMEOUT_MS}. A waiter that gives up earlier proceeds
 *    lock-free and refreshes CONCURRENTLY, spending a single-use refresh token twice.
 *
 *  - **Budget > TTL.** A waiter must still be waiting when a CRASHED holder's lease
 *    expires, because expiry is the only recovery from a crash.
 *
 * The TTL itself may be shorter than a mint: the holder renews its lease three times per
 * TTL for as long as it works. So the TTL is only how long a run waits after a crash.
 */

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
 * `YOTPO_TOKEN_MINT_TIMEOUT_MS`. The invariant assertion below turns getting
 * that wrong into a refused boot rather than a silent return of the race.
 */
export const CONNECTOR_TOKEN_MINT_TIMEOUT_MS = requirePosIntEnv('CONNECTOR_TOKEN_MINT_TIMEOUT_MS', process.env['CONNECTOR_TOKEN_MINT_TIMEOUT_MS'], 30_000);

/** Headroom over the mint timeout for the Vault read + write-back (with its retries) either side of it. */
const LEASE_WAIT_MARGIN_MS = 10_000;

/**
 * How long the lease outlives a holder that no longer renews it, in milliseconds: what
 * the next run waits after a crash. Long enough to survive a pause of the event loop.
 */
export const CONNECTOR_REFRESH_LEASE_TTL_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_TTL_MS', process.env['CONNECTOR_REFRESH_LEASE_TTL_MS'], 9_000);

/**
 * How long a loser waits to acquire the lease before giving up and proceeding lock-free,
 * in milliseconds, and how long a holder may go on renewing it. Bounded because the
 * fallback is not an error: it is how resolving worked before there was a lease.
 */
export const CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS', process.env['CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS'], CONNECTOR_TOKEN_MINT_TIMEOUT_MS + LEASE_WAIT_MARGIN_MS);

/**
 * Enforce the ordering invariant, refusing to boot rather than running with a
 * silently-wrong combination: all three values can be overridden independently.
 */
export function assertLeaseOrderingInvariant(mintTimeoutMs: number, leaseTtlMs: number, waitBudgetMs: number): void {
  if (waitBudgetMs <= mintTimeoutMs) {
    throw new Error(
      `Invalid connector refresh-lease config: CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS=${waitBudgetMs} must be GREATER than CONNECTOR_TOKEN_MINT_TIMEOUT_MS=${mintTimeoutMs}. ` +
        `A waiter that gives up during a token mint refreshes concurrently — the double-spend the lease exists to prevent.`,
    );
  }
  if (waitBudgetMs <= leaseTtlMs) {
    throw new Error(
      `Invalid connector refresh-lease config: CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS=${waitBudgetMs} must be GREATER than CONNECTOR_REFRESH_LEASE_TTL_MS=${leaseTtlMs}. ` +
        `A waiter that gives up before a crashed holder's lease expires proceeds lock-free and races it.`,
    );
  }
}

assertLeaseOrderingInvariant(CONNECTOR_TOKEN_MINT_TIMEOUT_MS, CONNECTOR_REFRESH_LEASE_TTL_MS, CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS);

/** First retry delay; doubles up to {@link CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS}. */
export const CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS', process.env['CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS'], 50);

/**
 * Ceiling on the backoff between acquisition attempts. Keeps a waiter's
 * worst-case idle time after the holder finishes to half a second, so the lease
 * adds latency measured against the refresh it is serialising, not against the
 * poll interval.
 */
export const CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS', process.env['CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS'], 500);
