// svc/src/cost/handlers/tool.handler.ts
import type { CostRangeStringified } from './types.js';

/** Tool vertices contribute output size to upstream Agent's growth model, but no direct USD cost. */
export function estimateToolCost(): CostRangeStringified {
  return { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
}
