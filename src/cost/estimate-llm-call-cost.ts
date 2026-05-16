import type { CostRangeStringified } from './handlers/types';
import type { ModelPricing } from './pricing-table';

export function estimateLlmCallCost(params: {
  modelId: string | null;
  inputTokens: number;
  outputTokens: number;
  retryFactor: number;
  lookupPricing: (id: string) => ModelPricing | null;
}): CostRangeStringified {
  const { modelId, inputTokens, outputTokens, retryFactor, lookupPricing } = params;
  if (!modelId) {
    return {
      lowUsd: '0.000000',
      expectedUsd: '0.000000',
      highUsd: '0.000000',
      warning: 'no model resolved',
    };
  }
  const pricing = lookupPricing(modelId);
  if (!pricing) {
    return {
      lowUsd: '0.000000',
      expectedUsd: '0.000000',
      highUsd: '0.000000',
      warning: `no pricing for model ${modelId}`,
    };
  }

  const singleCallUsd =
    (inputTokens * pricing.inputPerMtok) / 1_000_000 +
    (outputTokens * pricing.outputPerMtok) / 1_000_000;

  const low = singleCallUsd;
  const expected = singleCallUsd * retryFactor;
  const high = singleCallUsd * retryFactor;

  return {
    lowUsd: low.toFixed(6),
    expectedUsd: expected.toFixed(6),
    highUsd: high.toFixed(6),
  };
}
