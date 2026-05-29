// svc/src/cost/handlers/passthrough.handler.ts
import type { CostRangeStringified } from './types.js';

/** Filter / Mapper / passthrough vertices have no direct cost; they only resize their input. */
export function estimatePassthroughCost(): CostRangeStringified {
  return { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
}
