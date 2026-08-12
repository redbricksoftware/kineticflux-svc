// svc/src/cost/usd-amount.ts

/**
 * Ceiling for every money field the cost estimate emits.
 *
 * `CostEstimateVertexDTO` / `CostEstimateTotalsDTO` pin `lowUsd` / `expectedUsd`
 * / `highUsd` to numeric(12,6) AND to /^\d+(\.\d+)?$/. A raw float reaching
 * `toFixed(6)` can break both: a value ≥ 1e21 renders in exponential notation
 * ("1e+21"), NaN/Infinity render as "NaN"/"Infinity", and anything over
 * 999999.999999 does not fit numeric(12,6) at all. Loop multiplication compounds
 * per-vertex costs by up to 100K per nesting level, so those magnitudes are
 * reachable from an ordinary (if absurd) graph.
 *
 * Policy is clamp-and-warn rather than throw: the estimate is advisory and
 * pre-run, and a thrown estimate surfaces in the editor as a bare "Could not
 * compute estimate." banner — strictly less useful than a ceiling value plus a
 * warning naming the real magnitude.
 */
export const MAX_USD_AMOUNT = 999_999.999999;
export const MAX_USD_AMOUNT_STRING = '999999.999999';

export interface UsdAmount {
  /** Always matches /^\d+(\.\d+)?$/ and fits numeric(12,6). */
  usd: string;
  /** True when the emitted string no longer represents the computed value. */
  clamped: boolean;
}

export function toUsdAmount(value: number): UsdAmount {
  if (Number.isNaN(value)) return { usd: '0.000000', clamped: true };
  if (value <= 0) return { usd: '0.000000', clamped: value < 0 };
  if (value > MAX_USD_AMOUNT) return { usd: MAX_USD_AMOUNT_STRING, clamped: true };
  const fixed = value.toFixed(6);
  // toFixed rounds, so a value just under the ceiling can round past it.
  return parseFloat(fixed) > MAX_USD_AMOUNT ? { usd: MAX_USD_AMOUNT_STRING, clamped: true } : { usd: fixed, clamped: false };
}

/** Same clamp, for callers that only need the string. */
export function usdString(value: number): string {
  return toUsdAmount(value).usd;
}

/**
 * The un-clamped magnitude, for warning text. Deliberately `String(value)` —
 * a clamped number is a lie about magnitude on its own, so the warning has to
 * carry the real one, including in exponential form.
 */
export function describeUsd(value: number): string {
  return String(value);
}
