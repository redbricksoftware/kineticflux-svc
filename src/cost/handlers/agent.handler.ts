// svc/src/cost/handlers/agent.handler.ts
import type { AgentHandlerInput, CostRangeStringified } from './types.js';
import type { ModelPricing } from '../pricing-table.js';
import { describeUsd, MAX_USD_AMOUNT_STRING, toUsdAmount } from '../usd-amount.js';

export type { AgentHandlerInput, CostRangeStringified } from './types.js';

/**
 * Ceiling on how many iterations this handler will SIMULATE.
 *
 * `maxIterations` is read straight off the client-supplied graph (the estimate
 * endpoint takes an inline `flowData`), and the per-iteration cost is summed in
 * a loop — so `{"maxIterations": 1e9}` would spin the request thread for minutes.
 * The Agent component's own schema caps the input at 100, so this ceiling is
 * three orders of magnitude above anything a real graph can run.
 */
const MAX_SIMULATED_ITERATIONS = 10_000;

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

  const notes: string[] = [];

  const maxOut = safeMaxOutTokens;
  const requestedItersMax = Math.floor(safeMaxIterations);
  const itersMax = Math.min(requestedItersMax, MAX_SIMULATED_ITERATIONS);
  if (requestedItersMax > MAX_SIMULATED_ITERATIONS) {
    notes.push(`maxIterations ${requestedItersMax} exceeds the estimator's ${MAX_SIMULATED_ITERATIONS}-iteration simulation ceiling; the high bound is computed at ${MAX_SIMULATED_ITERATIONS} iterations`);
  }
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

  // Clamp rather than throw. This used to `throw new Error('cost overflow for
  // numeric(12,6)')`, which reached the controller as a 500 — for a request
  // whose only sin was an expensive graph, and after the Loop multiplier (which
  // runs LATER, in the service) had already made the same class of breach
  // unthrowable. One policy now covers both: the emitted string always fits the
  // DTO contract, and the warning carries the real magnitude.
  const lowAmount = toUsdAmount(low);
  const expectedAmount = toUsdAmount(expected);
  const highAmount = toUsdAmount(high);
  if (lowAmount.clamped || expectedAmount.clamped || highAmount.clamped) {
    notes.push(`estimated cost ${describeUsd(high)} exceeds the ${MAX_USD_AMOUNT_STRING} reporting ceiling; shown clamped`);
  }

  return {
    lowUsd: lowAmount.usd,
    expectedUsd: expectedAmount.usd,
    highUsd: highAmount.usd,
    ...(notes.length > 0 ? { warning: notes.join('; ') } : {}),
  };
}
