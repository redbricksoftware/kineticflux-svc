import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * Redis key prefix for the inbound-webhook replay guard (MED-3, 2026-08-03
 * trigger-workstream security review).
 *
 * Env-overridable per the workspace rule that no Redis key is a bare literal
 * (`feedback_redis-key-constants-never-hardcoded`), which also lets a dev box
 * sharing one Redis with a colleague isolate its traffic.
 */
export const WEBHOOK_REPLAY_KEY_PREFIX = process.env['KF_WEBHOOK_REPLAY_KEY_PREFIX'] ?? 'kf:wh:replay:';

/**
 * The replay identity of one inbound delivery.
 *
 * `bodyHash` is the sha256 of the RAW request bytes, with what else makes a delivery another event if the
 * vendor names that in a header (the topic of Shopify) — the same value the
 * `webhook_deliveries` dedup claim keys on. It is scoped by `triggerId` so a
 * body-hash collision across two triggers can never suppress a legitimate run,
 * exactly as `WebhookDeliveryService.claimAccepted` scopes its claim.
 *
 * WHY THE BODY HASH AND NOT THE SIGNATURE HEADER OR A VENDOR DELIVERY ID
 * ---------------------------------------------------------------------
 * Two other identities were considered and are deliberately NOT used:
 *
 *  - **The signature header value.** Unforgeable without the secret, so it
 *    looks like the strongest identity — but for the vendors that fold a
 *    timestamp into the signature (Stripe, Calendly, Zoom) a *legitimate*
 *    vendor retry of the same event is RE-SIGNED with a fresh timestamp and
 *    therefore carries a different signature. Keying on it would let every
 *    vendor retry through as a new delivery, which is the duplicate execution
 *    this guard exists to stop. The body is what stays byte-identical across a
 *    re-sign, and every strategy here signs the body, so an attacker's replay
 *    cannot vary it either.
 *
 *  - **A vendor delivery-id header** (`X-Shopify-Webhook-Id`,
 *    `X-Gitlab-Event-UUID`, `Linear-Delivery`, …). These are NOT covered by any
 *    vendor's signature: the HMAC is over the body alone. An attacker replaying
 *    a captured `(body, signature)` pair can therefore set the delivery id to a
 *    fresh random value and walk straight past a guard keyed on it. Worse, a
 *    guard that trusts it hands an attacker a suppression primitive — poison a
 *    delivery id and the genuine delivery carrying it is dropped. Signed
 *    delivery ids DO exist (Stripe's `evt_…` lives inside the body) but reading
 *    them is per-vendor body parsing, which is the opposite of the chokepoint
 *    this file implements. The database knows an event by that id as well, for as
 *    long as vendors repeat one (`vendorEventIdOf`); that comes on top of the body
 *    here and never instead of it, so a replay with a new id gains nothing.
 */
export function webhookReplayKey(triggerId: string, bodyHash: string): string {
  return `${WEBHOOK_REPLAY_KEY_PREFIX}${triggerId}:${bodyHash}`;
}

/**
 * Floor on how long one delivery identity is remembered, in seconds.
 *
 * The effective TTL is `max(WEBHOOK_REPLAY_TTL_SECONDS, trigger.config.replayWindowSeconds)`
 * — never shorter than the signature timestamp tolerance the strategy itself
 * enforces, because that is precisely what makes replay protection AIRTIGHT for
 * the timestamp-gated vendors: outside the tolerance the strategy rejects the
 * stale timestamp, inside it this guard rejects the repeat. There is no gap
 * between the two for Stripe / Calendly / Zoom.
 *
 * For the vendors that sign no timestamp (Shopify, GitLab, Airtable, Notion,
 * Jira, Linear, Typeform) no such bound exists to meet — replay is
 * vendor-inherently unbounded there, and a TTL can only narrow the window, not
 * close it. 15 minutes is 3× the 300 s platform default: it triples the
 * effective protection over the 5-minute `webhook_deliveries` claim without
 * reaching the hour scale at which a sender that legitimately emits
 * byte-identical bodies (a content-free heartbeat) would start seeing its
 * second delivery suppressed. Operators with such a sender can lower it.
 */
export const WEBHOOK_REPLAY_TTL_SECONDS = requirePosIntEnv('WEBHOOK_REPLAY_TTL_SECONDS', process.env['WEBHOOK_REPLAY_TTL_SECONDS'], 15 * 60);

/**
 * Value stored while the winning delivery is still inside `enqueue()`. Read by
 * a concurrent duplicate as "the winner exists but has no run id yet", which is
 * the same in-flight state `WebhookDeliveryService.claimAccepted` expresses with
 * a NULL `flowRunId`.
 */
export const WEBHOOK_REPLAY_PENDING = 'pending';

/**
 * How long to retain body-hash dedup state. Within this window a second
 * delivery with the same bodyHash from the same trigger is suppressed and
 * the prior run id is returned — preventing duplicate flow runs when the
 * sender retries on timeout. Defaults to 5 minutes; override via env.
 *
 * Number(env)-fail-open sweep: a malformed value used to silently resolve to
 * NaN, which would make every dedup-window comparison degrade unpredictably.
 * Refuse to boot on a bad operator-set value instead.
 */
export const WEBHOOK_DEDUP_WINDOW_MS = requirePosIntEnv('WEBHOOK_DEDUP_WINDOW_MS', process.env.WEBHOOK_DEDUP_WINDOW_MS, 5 * 60 * 1000);
