// svc/src/cost/handlers/agent.handler.ts
import type { AgentHandlerInput, CostRangeStringified } from './types.js';
import type { ModelPricing } from '../pricing-table.js';

export type { AgentHandlerInput, CostRangeStringified } from './types.js';

// Per spec 2026-05-10-cost-estimator-accuracy §5.7: with a real tokenizer
// (js-tiktoken), the chars/4 inaccuracy that justified 1.25× is gone. Residual
// variance covers tool-growth + Claude cl100k_base proxy approximation (~10%).
// Reverting to 1.25 is a one-line change if estimates run too tight.
const SAFETY_MULTIPLIER_HIGH = 1.1;

/**
 * Returns true when the pricing row carries both cache rates needed for the
 * Anthropic explicit-cache split (creation + read). OpenAI only has cacheRead.
 */
function isAnthropicEligible(pricing: ModelPricing): boolean {
  return typeof pricing.cacheCreationPerMtok === 'number' && typeof pricing.cacheReadPerMtok === 'number';
}

export function estimateAgentCost(input: AgentHandlerInput): CostRangeStringified {
  const pricing = input.modelId ? input.lookupPricing(input.modelId) : null;
  if (!pricing) {
    return {
      lowUsd: '0.000000',
      expectedUsd: '0.000000',
      highUsd: '0.000000',
      warning: input.modelId ? `unknown model '${input.modelId}'; cost not estimated` : 'no LlmComponent connected; cost not estimated',
    };
  }

  const safeCacheable = Number.isFinite(input.cacheableTokens) && input.cacheableTokens >= 0 ? input.cacheableTokens : 0;
  const safeFresh = Number.isFinite(input.freshTokens) && input.freshTokens >= 0 ? input.freshTokens : 0;
  const safeMaxOutTokens = Number.isFinite(input.maxOutTokens) && input.maxOutTokens >= 0 ? input.maxOutTokens : 0;
  // svc-16-F1: clamp to ≥ 1 so the invariant low <= expected <= high holds.
  // An agent always runs at least one iteration; 0 (or a missing value) means
  // "use the default 1 iteration" for cost estimation purposes.
  const safeMaxIterations = Number.isFinite(input.maxIterations) && input.maxIterations >= 1 ? input.maxIterations : 1;
  const safeExpectedIters = Number.isFinite(input.contract.expectedIterations) && input.contract.expectedIterations >= 0 ? input.contract.expectedIterations : 0;
  const safeGrowth = Number.isFinite(input.contract.toolGrowthFactor) && input.contract.toolGrowthFactor >= 0 ? input.contract.toolGrowthFactor : 0;

  const maxOut = safeMaxOutTokens;
  const itersMax = Math.floor(safeMaxIterations);
  const itersExp = Math.min(safeExpectedIters, itersMax);
  const growth = safeGrowth;

  // Cache split: applies when contract declares providerCacheable === 'anthropic-explicit',
  // the model's pricing row carries both cacheCreation + cacheRead rates (Anthropic models),
  // and the caller supplied a non-zero cacheableTokens.
  const useCacheSplit = safeCacheable > 0 && input.contract.providerCacheable === 'anthropic-explicit' && isAnthropicEligible(pricing);

  // pricing is non-null here — the early-return above guards the null case.
  const p = pricing;

  /**
   * Per-iteration cost for iteration index `i` (0-based).
   *   - Fresh tokens always bill at inputPerMtok, with growth factor applied.
   *   - Cacheable tokens:
   *       iter 0 → cacheCreationPerMtok (write the cache)
   *       iter ≥1 → cacheReadPerMtok  (reuse the cache)
   *   - When useCacheSplit is false, all tokens (fresh + cacheable) bill at inputPerMtok.
   */
  function iterCost(i: number): number {
    const outCost = (maxOut * p.outputPerMtok) / 1e6;
    if (useCacheSplit) {
      const cacheRate = i === 0 ? p.cacheCreationPerMtok! : p.cacheReadPerMtok!;
      const freshGrown = safeFresh * (1 + growth * i);
      return (safeCacheable * cacheRate) / 1e6 + (freshGrown * p.inputPerMtok) / 1e6 + outCost;
    } else {
      const totalTokens = (safeCacheable + safeFresh) * (1 + growth * i);
      return (totalTokens * p.inputPerMtok) / 1e6 + outCost;
    }
  }

  const low = iterCost(0);

  let expected = 0;
  for (let i = 0; i < itersExp; i++) {
    expected += iterCost(i);
  }

  let highRaw = 0;
  for (let i = 0; i < itersMax; i++) {
    highRaw += iterCost(i);
  }
  const high = highRaw * SAFETY_MULTIPLIER_HIGH;

  if (high >= 1_000_000) throw new Error(`cost overflow for numeric(12,6): ${high}`);

  return {
    lowUsd: low.toFixed(6),
    expectedUsd: expected.toFixed(6),
    highUsd: high.toFixed(6),
  };
}
