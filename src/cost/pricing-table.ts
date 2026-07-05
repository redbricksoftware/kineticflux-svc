/**
 * Bootstrap fallback pricing — used by PricingCacheService when token-svc is
 * unreachable at boot or has no cached snapshot yet. The runtime authority for
 * pricing is `PricingCacheService` (svc/src/cost/pricing-cache.service.ts),
 * which fetches from token-svc.
 *
 * Verified 2026-05-10 against published rate cards. Spec:
 * meta/docs/superpowers/specs/2026-05-10-cost-estimator-accuracy-design.md §4.2
 *
 * Anthropic lineup refreshed 2026-07-05 to the current models (Opus 4.8,
 * Sonnet 5, Haiku 4.5, Fable 5) for the Assist model picker. Assist never bills
 * the client for platform-key usage — these Anthropic rates feed token
 * logging/reference and cost estimates only, so exact-to-the-cent isn't
 * load-bearing. The OpenAI rows below are dormant (no OpenAI provider option in
 * the UI as of 2026-07-05) but kept for the still-wired OpenAI adapter.
 *
 * Cache fields:
 *   cacheCreationPerMtok — Anthropic 5-minute cache write rate (1.25× input).
 *     Null for OpenAI (no cache-write charge).
 *   cacheReadPerMtok — discounted rate for cache-hit input tokens. Null when
 *     the provider has no published cache discount.
 *
 * 1-hour Anthropic cache TTL pricing is out of scope (would require call-site
 * tracking of which TTL was used; deferred to future spec).
 */
export interface ModelPricing {
  inputPerMtok: number;
  outputPerMtok: number;
  cacheCreationPerMtok?: number;
  cacheReadPerMtok?: number;
  /**
   * Non-token rates for STT (per audio-second) / TTS (per character), expressed
   * as micros (1e-6 USD) per unit — i.e. token-svc's micro_cents-per-unit / 100,
   * the same scaling the per-token rates use. Undefined/0 for token models.
   * Used by computeCostMicrosLocal to cost STT/TTS run vertices locally.
   */
  audioSecondMicros?: number;
  charMicros?: number;
}

export const BOOTSTRAP_PRICING: Readonly<Record<string, ModelPricing>> = Object.freeze({
  // Anthropic (cache-write = 1.25× input; cache-read = 0.1× input)
  'claude-opus-4-8': { inputPerMtok: 5.0, outputPerMtok: 25.0, cacheCreationPerMtok: 6.25, cacheReadPerMtok: 0.5 },
  'claude-sonnet-5': { inputPerMtok: 3.0, outputPerMtok: 15.0, cacheCreationPerMtok: 3.75, cacheReadPerMtok: 0.3 },
  'claude-haiku-4-5': { inputPerMtok: 1.0, outputPerMtok: 5.0, cacheCreationPerMtok: 1.25, cacheReadPerMtok: 0.1 },
  'claude-fable-5': { inputPerMtok: 10.0, outputPerMtok: 50.0, cacheCreationPerMtok: 12.5, cacheReadPerMtok: 1.0 },
  // OpenAI gpt-5 family
  'gpt-5': { inputPerMtok: 1.25, outputPerMtok: 10.0, cacheReadPerMtok: 0.125 },
  'gpt-5-mini': { inputPerMtok: 0.25, outputPerMtok: 2.0, cacheReadPerMtok: 0.025 },
  'gpt-5-nano': { inputPerMtok: 0.05, outputPerMtok: 0.4, cacheReadPerMtok: 0.005 },
  // OpenAI gpt-4.1 family
  'gpt-4.1': { inputPerMtok: 2.0, outputPerMtok: 8.0, cacheReadPerMtok: 0.5 },
  'gpt-4.1-mini': { inputPerMtok: 0.4, outputPerMtok: 1.6, cacheReadPerMtok: 0.1 },
  // OpenAI gpt-4o family
  'gpt-4o': { inputPerMtok: 2.5, outputPerMtok: 10.0, cacheReadPerMtok: 1.25 },
  'gpt-4o-mini': { inputPerMtok: 0.15, outputPerMtok: 0.6, cacheReadPerMtok: 0.075 },
  // OpenAI reasoning models
  o3: { inputPerMtok: 2.0, outputPerMtok: 8.0, cacheReadPerMtok: 0.5 },
  'o4-mini': { inputPerMtok: 1.1, outputPerMtok: 4.4, cacheReadPerMtok: 0.275 },
});
