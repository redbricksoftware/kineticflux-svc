/**
 * Redis key + TTL constants for GitHub webhook delivery dedup (W10).
 *
 * GitHub assigns every webhook delivery a globally-unique `X-GitHub-Delivery`
 * UUID and re-sends the SAME delivery id when it retries a failed/timed-out
 * delivery (its automatic redelivery burst happens within minutes). Without
 * dedup, a retry after we had already accepted + enqueued the first attempt
 * would enqueue a duplicate flow run. We claim the delivery id once via
 * `SET <key> 1 NX EX <ttl>`; a failed NX means we have already processed this
 * delivery and the duplicate is ignored.
 *
 * Key-constant convention (memory: redis-key-constants-never-hardcoded): the
 * prefix is defined here and imported, never inlined at the call site. The TTL
 * is env-overridable, mirroring `WEBHOOK_DEDUP_WINDOW_MS` in webhookIngress.
 */

/** Redis key prefix; full key is `${PREFIX}<triggerId>:<deliveryId>`. */
export const GITHUB_DELIVERY_DEDUP_KEY_PREFIX = 'kf:gh:delivery:';

/**
 * Dedup retention window in seconds. Defaults to 1 hour — comfortably covers
 * GitHub's automatic retry window while keeping Redis footprint bounded.
 * Override with `GITHUB_DELIVERY_DEDUP_TTL_SECONDS`.
 *
 * NaN guard (svc-12-F4): parseInt returns NaN for non-numeric values (e.g.
 * '1h', 'true'). Without the guard, a misconfigured env var silently breaks
 * every GitHub webhook delivery (ioredis rejects a NaN EX → 500 on every
 * inbound delivery) rather than falling back to the default.
 */
const _rawTtl = Number.parseInt(process.env.GITHUB_DELIVERY_DEDUP_TTL_SECONDS ?? String(60 * 60), 10);
export const GITHUB_DELIVERY_DEDUP_TTL_SECONDS = Number.isInteger(_rawTtl) && _rawTtl > 0 ? _rawTtl : 3600;
