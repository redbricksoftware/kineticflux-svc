// svc/src/cost/handlers/api-call.handler.ts
import type { CostRangeStringified } from './types.js';
import { MAX_USD_AMOUNT, MAX_USD_AMOUNT_STRING } from '../usd-amount.js';

export function estimateApiCallCost(input: { pricePerCallMicros: string }): CostRangeStringified {
  // Input is integer micro-USD (USD × 1_000_000) as a BIGINT-safe string. Format
  // to a 6-dp USD string with integer math only — never float-divide money.
  const micros = Number(input.pricePerCallMicros);
  const safe = Number.isSafeInteger(micros) && micros >= 0 ? micros : 0;
  const dollars = Math.floor(safe / 1_000_000);
  const frac = (safe % 1_000_000).toString().padStart(6, '0');
  const v = `${dollars}.${frac}`;
  // A safe-integer micros value reaches $9e9, which does not fit numeric(12,6).
  // Clamp for the same DTO-contract reason the model handlers do (integer math
  // preserved: the comparison is on the already-formatted value).
  if (dollars > MAX_USD_AMOUNT) {
    return {
      lowUsd: MAX_USD_AMOUNT_STRING,
      expectedUsd: MAX_USD_AMOUNT_STRING,
      highUsd: MAX_USD_AMOUNT_STRING,
      warning: `pricePerCallMicros ${input.pricePerCallMicros} exceeds the ${MAX_USD_AMOUNT_STRING} reporting ceiling; shown clamped`,
    };
  }
  return { lowUsd: v, expectedUsd: v, highUsd: v };
}
