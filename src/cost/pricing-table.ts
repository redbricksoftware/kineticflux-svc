/**
 * Bootstrap fallback pricing — used by PricingCacheService when token-svc is
 * unreachable at boot or has no cached snapshot yet. The runtime authority for
 * pricing is `PricingCacheService` (svc/src/cost/pricing-cache.service.ts),
 * which fetches from token-svc.
 *
 * Verified 2026-05-04 against https://platform.claude.com/docs/en/about-claude/pricing.
 *
 * Note: this table uses base input pricing. It does NOT discount Anthropic
 * cache reads. See svc/src/cost/pricing-cache.service.ts for the live snapshot.
 */
export interface ModelPricing {
  inputPerMtok: number;
  outputPerMtok: number;
}

export const BOOTSTRAP_PRICING: Readonly<Record<string, ModelPricing>> = Object.freeze({
  'claude-opus-4-7':   { inputPerMtok: 5.0,  outputPerMtok: 25.0 },
  'claude-sonnet-4-6': { inputPerMtok: 3.0,  outputPerMtok: 15.0 },
  'claude-haiku-4-5':  { inputPerMtok: 1.0,  outputPerMtok:  5.0 },
});
