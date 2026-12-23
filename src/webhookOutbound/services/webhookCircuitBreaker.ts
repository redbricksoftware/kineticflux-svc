import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * Per-HOST outbound-webhook circuit breaker knobs (RES-SVC-11r).
 *
 * RES-SVC-11 raised delivery concurrency to 8, which fixed head-of-line
 * blocking but did nothing about the underlying waste: a receiver that is down
 * still absorbs 5 attempts × 10s per delivery, for EVERY delivery queued
 * against it, for as long as it stays down. With concurrency 8 that is now 8
 * slots burning simultaneously on a host that is answering nothing — the
 * global 50/sec limiter happily keeps feeding them.
 *
 * The breaker is a pure OPTIMISATION and must never become a delivery blocker:
 * every Redis interaction in `WebhookCircuitBreakerService` fails OPEN, and
 * `WEBHOOK_CB_ENABLED=false` bypasses it entirely.
 */

/**
 * Escape hatch. Any value other than the exact string `false` leaves the
 * breaker on, so a typo cannot silently disable it (the failure mode we care
 * about is "breaker accidentally off", not "breaker accidentally on" — an
 * accidentally-on breaker only ever delays, never drops).
 */
export const WEBHOOK_CB_ENABLED = process.env.WEBHOOK_CB_ENABLED !== 'false';

/**
 * Rolling window over which failures accumulate toward the trip threshold.
 * Fixed (not sliding): the TTL is set on the write that establishes the
 * counter and is NOT re-armed by later failures, so the window genuinely rolls
 * instead of being held open forever by a steady trickle.
 */
export const WEBHOOK_CB_WINDOW_MS = requirePosIntEnv('WEBHOOK_CB_WINDOW_MS', process.env.WEBHOOK_CB_WINDOW_MS, 600_000);

/** Failures within one window that trip the breaker for a host. */
export const WEBHOOK_CB_THRESHOLD = requirePosIntEnv('WEBHOOK_CB_THRESHOLD', process.env.WEBHOOK_CB_THRESHOLD, 10);

/**
 * How long the breaker stays open before the next job through is allowed to
 * probe. Doubles as the TTL of the open marker, so "cooldown elapsed" and
 * "marker gone" are the same fact and cannot drift apart.
 */
export const WEBHOOK_CB_COOLDOWN_MS = requirePosIntEnv('WEBHOOK_CB_COOLDOWN_MS', process.env.WEBHOOK_CB_COOLDOWN_MS, 300_000);

/**
 * Failure counter for one host. Plain INCR with a window TTL — see
 * `debitOrgTokenBucket`, which is the shared INCR+EXPIRE-on-establish
 * primitive this reuses.
 */
export function webhookCircuitBreakerKey(target: string): string {
  return `kf:webhook:cb:${target}`;
}

/**
 * Open marker for one host. Present ⇒ the breaker is open and deliveries are
 * deferred; absent while the counter is still at/over threshold ⇒ HALF-OPEN,
 * i.e. the next job through probes for real.
 *
 * This is a SEPARATE key from the counter on purpose. With only the counter,
 * "tripped" would mean "count >= threshold", which stays true for the whole
 * 10-minute window — so every job would be deferred until the window lapsed and
 * there would be no half-open probe at all. The short-TTL marker is what makes
 * the cooldown, and therefore recovery, actually happen.
 */
export function webhookCircuitBreakerOpenKey(target: string): string {
  return `kf:webhook:cb:${target}:open`;
}

/**
 * Whether an HTTP status counts as evidence that the HOST is unhealthy.
 *
 * Deliberately NOT "any non-2xx", even though the processor retries every
 * non-2xx. The breaker is per-HOST and therefore CROSS-TENANT: one org's
 * malformed payload earning a 400 from a shared receiver (hooks.slack.com,
 * an API-gateway host, …) must not defer every other org's deliveries to that
 * same host. A 4xx also means the host answered — it is up.
 *
 * So only the statuses that mean "this endpoint cannot take traffic right now"
 * count: 5xx (server-side failure), 429 (explicitly told to back off) and 408
 * (the server itself timed the request out).
 *
 * Other 4xx are neither a failure nor a success for breaker purposes: they do
 * not increment, and they do not clear a counter built up by real outages
 * either. Only a 2xx closes the breaker.
 */
export function isHostFailureStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}
