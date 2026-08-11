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
 * The lease is keyed on the connector-instance id alone — the id IS the unit of
 * contention, because it is the row whose single Vault `SecretRef` every
 * concurrent resolve reads, refreshes and writes back.
 */
export function connectorRefreshLeaseKey(connectorInstanceId: string): string {
  return `${CONNECTOR_REFRESH_LEASE_KEY_PREFIX}${connectorInstanceId}`;
}

/**
 * THE ORDERING INVARIANT THIS FILE EXISTS TO HOLD
 * ==============================================
 *
 *     WAIT_BUDGET_MS  >  LEASE_TTL_MS  >  TOKEN_MINT_TIMEOUT_MS
 *
 * Both inequalities are correctness requirements, not preferences, and both
 * were violated by the first cut of this file (TTL 15 s, budget 12 s, against a
 * 30 s mint timeout). What each one buys:
 *
 *  - **TTL > mint timeout.** The lease must outlive the slowest materialise the
 *    holder can legally perform. Every vendor token service aborts its mint at
 *    {@link CONNECTOR_TOKEN_MINT_TIMEOUT_MS}, so a slow-but-not-failing IdP
 *    keeps the holder inside `work()` for up to that long. With a shorter TTL
 *    the lease expires UNDER the still-running holder, the next resolve
 *    acquires cleanly, and the two refresh CONCURRENTLY — precisely the
 *    double-spend this service prevents, arriving exactly when the vendor is
 *    degraded and resolves are piling up. (The fencing token stops the
 *    overrunning holder from deleting the successor's lease, but it cannot
 *    un-run the second refresh.)
 *
 *  - **Budget > TTL.** A waiter must still be waiting when a CRASHED holder's
 *    lease expires. A pod SIGKILLed mid-refresh never releases, so expiry is
 *    the only recovery; if the waiter gives up first it proceeds lock-free and
 *    the crash turns into the very race the lease was taken for. Waiting past
 *    the TTL costs nothing extra — the lease is provably free by then.
 *
 * The cost of the larger numbers is worst-case added latency to a run start
 * while a genuine refresh is in flight. That is the right trade: the waiting
 * run was going to block on its own 30 s mint anyway, and the alternative is a
 * stranded connection.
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

/** Headroom over the mint timeout for the Vault read + write-back either side of it. */
const LEASE_TTL_MARGIN_MS = 5_000;

/** Headroom over the TTL so a waiter outlives a crashed holder's expiry. */
const LEASE_WAIT_MARGIN_MS = 5_000;

/**
 * How long a holder may keep the lease before it expires on its own, in
 * milliseconds. DERIVED from {@link CONNECTOR_TOKEN_MINT_TIMEOUT_MS} — see the
 * ordering invariant above.
 *
 * Expiry, not a released lock, is the self-healing mechanism here (a pod
 * SIGKILLed mid-refresh never runs its release path), exactly as it is for the
 * OAuth state nonce.
 */
export const CONNECTOR_REFRESH_LEASE_TTL_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_TTL_MS', process.env['CONNECTOR_REFRESH_LEASE_TTL_MS'], CONNECTOR_TOKEN_MINT_TIMEOUT_MS + LEASE_TTL_MARGIN_MS);

/**
 * How long a loser waits to acquire the lease before giving up and proceeding
 * lock-free, in milliseconds. DERIVED from {@link CONNECTOR_REFRESH_LEASE_TTL_MS}
 * — see the ordering invariant above.
 *
 * Bounded rather than unbounded because the fallback is not an error: an
 * exhausted budget proceeds on today's (pre-lease) behaviour, which is the
 * honest floor. But the bound must sit ABOVE the TTL, or the waiter abandons a
 * crashed holder's lease three seconds before it would have become free.
 */
export const CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS', process.env['CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS'], CONNECTOR_REFRESH_LEASE_TTL_MS + LEASE_WAIT_MARGIN_MS);

/**
 * Enforce the ordering invariant, refusing to boot rather than running with a
 * silently-wrong combination — the same posture `requirePosIntEnv` takes on a
 * single malformed value, extended to the RELATIONSHIP between three of them.
 *
 * Needed because all three are independently env-overridable: an operator who
 * lowers only the TTL, or raises only the mint timeout, would otherwise
 * reintroduce concurrent refreshes with nothing to notice it. Exported so the
 * inequalities can be tested directly rather than only as they happen to
 * resolve today.
 */
export function assertLeaseOrderingInvariant(mintTimeoutMs: number, leaseTtlMs: number, waitBudgetMs: number): void {
  if (leaseTtlMs <= mintTimeoutMs) {
    throw new Error(
      `Invalid connector refresh-lease config: CONNECTOR_REFRESH_LEASE_TTL_MS=${leaseTtlMs} must be GREATER than CONNECTOR_TOKEN_MINT_TIMEOUT_MS=${mintTimeoutMs}. ` +
        `A lease that expires under a still-running token mint lets the next resolve refresh concurrently — the double-spend the lease exists to prevent.`,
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
