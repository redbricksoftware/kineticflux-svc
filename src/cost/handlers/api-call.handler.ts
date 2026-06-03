// svc/src/cost/handlers/api-call.handler.ts
import type { CostRangeStringified } from './types.js';

export function estimateApiCallCost(input: { pricePerCallMicros: string }): CostRangeStringified {
  // Input is integer micro-USD (USD × 1_000_000) as a BIGINT-safe string. Format
  // to a 6-dp USD string with integer math only — never float-divide money.
  const micros = Number(input.pricePerCallMicros);
  const safe = Number.isSafeInteger(micros) && micros >= 0 ? micros : 0;
  const dollars = Math.floor(safe / 1_000_000);
  const frac = (safe % 1_000_000).toString().padStart(6, '0');
  const v = `${dollars}.${frac}`;
  return { lowUsd: v, expectedUsd: v, highUsd: v };
}
