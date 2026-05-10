// svc/src/cost/handlers/agent.handler.ts
import type { AgentHandlerInput, CostRangeStringified } from './types';

export type { AgentHandlerInput, CostRangeStringified } from './types';

// Per spec 2026-05-10-cost-estimator-accuracy §5.7: with a real tokenizer
// (js-tiktoken), the chars/4 inaccuracy that justified 1.25× is gone. Residual
// variance covers tool-growth + Claude cl100k_base proxy approximation (~10%).
// Reverting to 1.25 is a one-line change if estimates run too tight.
const SAFETY_MULTIPLIER_HIGH = 1.10;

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

  const safeBaseTokens = Number.isFinite(input.baseTokens) && input.baseTokens >= 0 ? input.baseTokens : 0;
  const safeMaxOutTokens = Number.isFinite(input.maxOutTokens) && input.maxOutTokens >= 0 ? input.maxOutTokens : 0;
  const safeMaxIterations = Number.isFinite(input.maxIterations) && input.maxIterations >= 0 ? input.maxIterations : 0;
  const safeExpectedIters = Number.isFinite(input.contract.expectedIterations) && input.contract.expectedIterations >= 0 ? input.contract.expectedIterations : 0;
  const safeGrowth = Number.isFinite(input.contract.toolGrowthFactor) && input.contract.toolGrowthFactor >= 0 ? input.contract.toolGrowthFactor : 0;

  const baseTokens = safeBaseTokens;
  const maxOut = safeMaxOutTokens;
  const itersMax = Math.floor(safeMaxIterations);
  const itersExp = Math.min(safeExpectedIters, itersMax);
  const growth = safeGrowth;

  const lowTokens = baseTokens;
  const low = (lowTokens * pricing.inputPerMtok) / 1e6 + (maxOut * pricing.outputPerMtok) / 1e6;

  let expected = 0;
  for (let i = 0; i < itersExp; i++) {
    const ctxTokens = baseTokens * (1 + growth * i);
    expected += (ctxTokens * pricing.inputPerMtok) / 1e6 + (maxOut * pricing.outputPerMtok) / 1e6;
  }

  let highRaw = 0;
  for (let i = 0; i < itersMax; i++) {
    const ctxTokens = baseTokens * (1 + growth * i);
    highRaw += (ctxTokens * pricing.inputPerMtok) / 1e6 + (maxOut * pricing.outputPerMtok) / 1e6;
  }
  const high = highRaw * SAFETY_MULTIPLIER_HIGH;

  if (high >= 1_000_000) throw new Error(`cost overflow for numeric(12,6): ${high}`);

  return {
    lowUsd: low.toFixed(6),
    expectedUsd: expected.toFixed(6),
    highUsd: high.toFixed(6),
  };
}
