/**
 * Bootstrap fallback pricing — used by PricingCacheService when token-svc is
 * unreachable at boot or has no cached snapshot yet. The runtime authority for
 * pricing is `PricingCacheService` (svc/src/cost/pricing-cache.service.ts),
 * which fetches from token-svc.
 *
 * Holds the models Assist offers, at the standard rates token-svc seeds in its
 * migration 1781180000000-current-model-catalog.ts. Keep the two equal. This is
 * a BACKSTOP only: PricingCacheService is the runtime authority. Rates above the
 * long-prompt threshold (100k tokens for Haiku 5.5, 272k for the GPT models) are
 * not modelled here or in token-svc.
 *
 * Cache fields:
 *   cacheCreationPerMtok — cache write rate (1.25× input; 5-minute TTL for
 *     Anthropic).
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
  'claude-fable-5-2': { inputPerMtok: 8, outputPerMtok: 40, cacheCreationPerMtok: 10, cacheReadPerMtok: 0.2 },
  'claude-opus-5-6': { inputPerMtok: 4, outputPerMtok: 20, cacheCreationPerMtok: 5, cacheReadPerMtok: 0.2 },
  'claude-sonnet-5-6': { inputPerMtok: 2, outputPerMtok: 10, cacheCreationPerMtok: 2.5, cacheReadPerMtok: 0.1 },
  // Cache write is 0.125; token-svc stores whole micro-cents per token, so 0.13 (also for Luna).
  'claude-haiku-5-5': { inputPerMtok: 0.1, outputPerMtok: 0.5, cacheCreationPerMtok: 0.13, cacheReadPerMtok: 0.01 },
  'gpt-6.3-astra': { inputPerMtok: 8, outputPerMtok: 40, cacheCreationPerMtok: 10, cacheReadPerMtok: 0.4 },
  'gpt-6.2-sol': { inputPerMtok: 2, outputPerMtok: 10, cacheCreationPerMtok: 2.5, cacheReadPerMtok: 0.1 },
  'gpt-6.1-terra': { inputPerMtok: 1, outputPerMtok: 5, cacheCreationPerMtok: 1.25, cacheReadPerMtok: 0.05 },
  'gpt-6-luna': { inputPerMtok: 0.1, outputPerMtok: 0.5, cacheCreationPerMtok: 0.13, cacheReadPerMtok: 0.01 },
});
