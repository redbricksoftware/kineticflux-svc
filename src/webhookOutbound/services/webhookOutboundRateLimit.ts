import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';

/**
 * Per-org outbound-webhook rate cap (SVC-SEC-081).
 *
 * SECURITY: `WebhookOutboundDispatcherService.dispatchIfConfigured` fans out
 * one BullMQ `webhooks-delivery` job per terminal run event for a flow with a
 * configured webhookUrl. Nothing previously bounded how many deliveries a
 * single org could push in a burst — a high-frequency or looping flow could
 * flood the shared queue / hammer a slow receiver with unbounded POSTs, with
 * no per-org isolation (companion fix: a BullMQ queue-level `{max,duration}`
 * limiter in webhookOutbound.module.ts bounds GLOBAL delivery throughput
 * regardless of org).
 *
 * Default 120/min/org — double the run-enqueue cap (ORG_RUN_RATE_LIMIT_PER_MIN
 * default 60/min), since a single run can fan out more than one terminal
 * webhook-eligible event across its rerun chain and this is legitimate
 * self-triggered traffic (an org's own flow notifying an org-configured
 * endpoint), not the authenticated-attacker-vs-shared-resource threat model
 * the run-enqueue guard defends against.
 */
export const WEBHOOK_OUTBOUND_ORG_RATE_LIMIT_PER_MIN = requirePosIntEnv('WEBHOOK_OUTBOUND_ORG_RATE_LIMIT_PER_MIN', process.env.WEBHOOK_OUTBOUND_ORG_RATE_LIMIT_PER_MIN, 120);
export const WEBHOOK_OUTBOUND_ORG_RATE_LIMIT_WINDOW_SECONDS = 60;

export function webhookOutboundOrgRateLimitKey(organizationId: string): string {
  return `kf:webhook:org:${organizationId}:rl`;
}

/**
 * Queue-level BullMQ limiter for the `webhooks-delivery` queue (SVC-SEC-081).
 * This is the GLOBAL throughput bound — it caps how fast the worker starts
 * new delivery jobs regardless of which org(s) they belong to, complementing
 * (not replacing) the per-org token bucket above. Without it, no mechanism
 * bounded queue-flood/worker-saturation risk at all; the finding's "real risk
 * is head-of-line blocking" note (default single-worker concurrency=1, one
 * slow receiver's 10s timeout stalls everything behind it) means this limiter
 * is a coarse floor, not a fix for HOL blocking itself — raising processor
 * concurrency is a separate, out-of-scope change.
 *
 * Defaults: 50 jobs / 1000ms (50/sec) — generous for pre-launch traffic
 * volumes, bounds an extreme burst without throttling normal delivery.
 */
export const WEBHOOK_DELIVERY_LIMITER_MAX = requirePosIntEnv('WEBHOOK_DELIVERY_LIMITER_MAX', process.env.WEBHOOK_DELIVERY_LIMITER_MAX, 50);
export const WEBHOOK_DELIVERY_LIMITER_DURATION_MS = requirePosIntEnv('WEBHOOK_DELIVERY_LIMITER_DURATION_MS', process.env.WEBHOOK_DELIVERY_LIMITER_DURATION_MS, 1000);
