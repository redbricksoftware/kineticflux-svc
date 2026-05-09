/**
 * Single source of truth for per-model USD pricing. Used by:
 *   - svc/src/assist/services/cost-calculator.service.ts (post-hoc Assist cost)
 *   - svc/src/cost/cost-estimator.service.ts (pre-run flow estimate, future task)
 *
 * Verified 2026-05-04 against https://platform.claude.com/docs/en/about-claude/pricing.
 *
 * Note: this table uses base input pricing. It does NOT discount Anthropic
 * cache reads (0.1× base, i.e. $0.50/Mtok vs $5.00/Mtok for Opus). The
 * existing AssistService caches the system prompt via
 * `cache_control: { type: 'ephemeral' }`, so actual Anthropic billing is lower
 * than what we record whenever the system prompt is cache-hit. Tightening this
 * is queued (see the universal-cost-rounding spec §6 + the cost-estimator spec
 * §3 — thread `cache_creation_input_tokens` / `cache_read_input_tokens` through
 * the dispatch loop). Until then, our recorded cost is a conservative upper
 * bound, not exact.
 *
 * OpenAI rows are intentionally absent in v1 — rates are not yet locked in the
 * cost-estimator spec §12. Add them once verified.
 */
export interface ModelPricing {
  inputPerMtok: number;
  outputPerMtok: number;
}

export const PRICING: Readonly<Record<string, ModelPricing>> = Object.freeze({
  // Anthropic
  'claude-opus-4-7':   { inputPerMtok: 5.0,  outputPerMtok: 25.0 },
  'claude-sonnet-4-6': { inputPerMtok: 3.0,  outputPerMtok: 15.0 },
  'claude-haiku-4-5':  { inputPerMtok: 1.0,  outputPerMtok:  5.0 },
});

export function lookupPricing(modelId: string): ModelPricing | null {
  return PRICING[modelId] ?? null;
}
