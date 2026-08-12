import type { CostRangeStringified } from './handlers/types.js';
import type { ModelPricing } from './pricing-table.js';
import { describeUsd, MAX_USD_AMOUNT_STRING, toUsdAmount } from './usd-amount.js';

export function estimateLlmCallCost(params: { modelId: string | null; inputTokens: number; outputTokens: number; retryFactor: number; lookupPricing: (id: string) => ModelPricing | null }): CostRangeStringified {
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

  const singleCallUsd = (inputTokens * pricing.inputPerMtok) / 1_000_000 + (outputTokens * pricing.outputPerMtok) / 1_000_000;

  const low = singleCallUsd;
  const expected = singleCallUsd * retryFactor;
  const high = singleCallUsd * retryFactor;

  // Same clamp policy as the agent handler: the emitted strings must always fit
  // the response DTO's numeric(12,6) money contract.
  const lowAmount = toUsdAmount(low);
  const expectedAmount = toUsdAmount(expected);
  const highAmount = toUsdAmount(high);

  return {
    lowUsd: lowAmount.usd,
    expectedUsd: expectedAmount.usd,
    highUsd: highAmount.usd,
    ...(lowAmount.clamped || expectedAmount.clamped || highAmount.clamped ? { warning: `estimated cost ${describeUsd(high)} exceeds the ${MAX_USD_AMOUNT_STRING} reporting ceiling; shown clamped` } : {}),
  };
}
