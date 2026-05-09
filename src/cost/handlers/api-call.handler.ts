// svc/src/cost/handlers/api-call.handler.ts
import type { CostRangeStringified } from './types';

export function estimateApiCallCost(input: { pricePerCallUsd: number }): CostRangeStringified {
  const safe =
    Number.isFinite(input.pricePerCallUsd) && input.pricePerCallUsd >= 0 ? input.pricePerCallUsd : 0;
  const v = safe.toFixed(6);
  return { lowUsd: v, expectedUsd: v, highUsd: v };
}
