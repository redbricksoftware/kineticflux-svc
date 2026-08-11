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
 * How long a holder may keep the lease before it expires on its own, in
 * milliseconds.
 *
 * Must comfortably exceed a full materialise: a Vault read, an outbound token
 * round-trip to the vendor's IdP, and the Vault write-back. 15 s is roughly 3×
 * the slowest observed refresh and still short enough that a pod SIGKILLed
 * mid-refresh (every rolling deploy) frees the instance within one delivery's
 * patience rather than stranding it. Expiry — not a released lock — is the
 * self-healing mechanism here, exactly as it is for the OAuth state nonce.
 */
export const CONNECTOR_REFRESH_LEASE_TTL_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_TTL_MS', process.env['CONNECTOR_REFRESH_LEASE_TTL_MS'], 15_000);

/**
 * How long a loser waits to acquire the lease before giving up and proceeding
 * lock-free, in milliseconds.
 *
 * Bounded on purpose. Waiting longer than the holder could possibly need buys
 * nothing, and the fallback when the budget is exhausted is not an error — it
 * is today's (pre-lease) behaviour, which is the honest floor. Set slightly
 * below the lease TTL so a crashed holder's lease expires at about the moment
 * the waiter would otherwise give up, turning the common crash case into "the
 * next resolve acquires cleanly" rather than "two resolves race again".
 */
export const CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS', process.env['CONNECTOR_REFRESH_LEASE_WAIT_BUDGET_MS'], 12_000);

/** First retry delay; doubles up to {@link CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS}. */
export const CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS', process.env['CONNECTOR_REFRESH_LEASE_BASE_BACKOFF_MS'], 50);

/**
 * Ceiling on the backoff between acquisition attempts. Keeps a waiter's
 * worst-case idle time after the holder finishes to half a second, so the lease
 * adds latency measured against the refresh it is serialising, not against the
 * poll interval.
 */
export const CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS = requirePosIntEnv('CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS', process.env['CONNECTOR_REFRESH_LEASE_MAX_BACKOFF_MS'], 500);
