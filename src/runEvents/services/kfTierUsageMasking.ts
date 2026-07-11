/**
 * Sentinel provider/model value substituted for a KF-tier usage record's
 * actual-served identity on general run-event read/stream surfaces
 * (SEC-B-01, security review, Flux B Task 21). Obviously a placeholder, not
 * a real vendor/model slug — the real identity is available only through the
 * TIER_MODEL_DISCLOSE-gated `served-models` endpoint.
 */
export const KF_TIER_MASKED_IDENTITY = 'kf-tier';

interface UsageWireLike {
  provider?: unknown;
  model?: unknown;
  providerSource?: unknown;
  [key: string]: unknown;
}

/**
 * SEC-B-01 (security review, Flux B Task 21): a `vertex-built`/`vertex-failed`
 * event's `usage[]` carries the actual-served provider/model — for a KF-tier
 * call, that's the real underlying vendor (e.g. `anthropic`/`claude-sonnet-4-6`)
 * after failover, not the opaque tier badge. That identity must reach org
 * users ONLY through the TIER_MODEL_DISCLOSE-gated `served-models` endpoint
 * (`svc-wtB/src/tiers/controllers/tierServedModel.controller.ts`) — never a
 * general run-events read/stream surface, which any org member with
 * FLOW_READ can reach regardless of the org's model-disclosure toggle. Two
 * call sites share this function: `StreamToPubSubBridge.poll()` (the
 * per-run pub/sub fan-out) and `RunEventsService.pipeStream()` (the direct
 * shared-stream SSE fallback used when `SSE_GATEWAY_DEPLOYED` is off).
 *
 * Masks `provider`/`model` on every `usage[]` entry whose
 * `providerSource === 'KF_TIER'`. `providerSource`/`tierKey`/`tierVersion`
 * (the opaque tier-badge data) and every other field (tokens, cost) pass
 * through unchanged. BYO records (no `providerSource`, or a value other than
 * `'KF_TIER'`) are untouched — the org supplied that credential, so seeing
 * its own provider/model is expected.
 *
 * Deliberately does NOT touch the runner's emit source (`engine/run-events.ts`)
 * or the token-svc billing POST (`runEventsConsumer.service.ts`'s
 * `resolveUsage`) — both need full provider/model fidelity: the runner's wire
 * event is also what the persistence consumer reads to bill token-svc, and
 * masking at the emit source would strip that fidelity for everyone, not just
 * these read/stream surfaces. This is a read-path-only redaction.
 *
 * Fast-paths to the ORIGINAL string, byte-identical, whenever there is
 * nothing to mask (no `usage[]`, or no KF_TIER record in it) — most events
 * carry no `usage` at all, and unconditionally round-tripping every event
 * through JSON.parse/JSON.stringify would risk incidental formatting drift
 * (key order, number formatting) for events that don't need it.
 */
export function maskKfTierUsageIdentity(payloadJson: string): string {
  let parsed: { usage?: unknown } | undefined;
  try {
    parsed = JSON.parse(payloadJson) as { usage?: unknown };
  } catch {
    return payloadJson;
  }
  if (!Array.isArray(parsed.usage) || parsed.usage.length === 0) return payloadJson;
  const usage = parsed.usage as UsageWireLike[];
  if (!usage.some((u) => u?.providerSource === 'KF_TIER')) return payloadJson;

  const masked = {
    ...parsed,
    usage: usage.map((u) => (u?.providerSource === 'KF_TIER' ? { ...u, provider: KF_TIER_MASKED_IDENTITY, model: KF_TIER_MASKED_IDENTITY } : u)),
  };
  return JSON.stringify(masked);
}
