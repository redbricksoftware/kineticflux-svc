// svc/src/cost/handlers/llm-handle.handler.ts
import type { CostRangeStringified } from './types.js';

/** LlmComponent emits a handle, not a paid call. Cost accrues at the Agent that uses the handle. */
export function estimateLlmHandleCost(): CostRangeStringified {
  return { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };
}
