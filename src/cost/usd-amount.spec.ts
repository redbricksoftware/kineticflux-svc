import { describeUsd, MAX_USD_AMOUNT, MAX_USD_AMOUNT_STRING, toUsdAmount, usdString } from './usd-amount.js';

/** The contract every emitted money field must satisfy (CostEstimateVertexDTO). */
const MONEY = /^\d+(\.\d+)?$/;

describe('toUsdAmount', () => {
  it('formats an ordinary amount to 6 dp without clamping', () => {
    expect(toUsdAmount(1.5)).toEqual({ usd: '1.500000', clamped: false });
    expect(toUsdAmount(0)).toEqual({ usd: '0.000000', clamped: false });
    expect(toUsdAmount(0.0000004)).toEqual({ usd: '0.000000', clamped: false });
  });

  it('clamps at the numeric(12,6) ceiling', () => {
    expect(toUsdAmount(MAX_USD_AMOUNT)).toEqual({ usd: MAX_USD_AMOUNT_STRING, clamped: false });
    expect(toUsdAmount(MAX_USD_AMOUNT + 0.000001)).toEqual({ usd: MAX_USD_AMOUNT_STRING, clamped: true });
    // toFixed rounds, so a value under the ceiling can round past it.
    expect(toUsdAmount(999_999.9999996)).toEqual({ usd: MAX_USD_AMOUNT_STRING, clamped: true });
  });

  it('never emits exponential notation — the case toFixed(6) gets wrong at 1e21', () => {
    expect((1e21).toFixed(6)).toBe('1e+21');
    expect(toUsdAmount(1e21).usd).toBe(MAX_USD_AMOUNT_STRING);
    expect(toUsdAmount(1e21).usd).toMatch(MONEY);
    expect(toUsdAmount(9.87e300).usd).toMatch(MONEY);
  });

  it('never emits NaN/Infinity/negative strings', () => {
    expect(toUsdAmount(Number.NaN)).toEqual({ usd: '0.000000', clamped: true });
    expect(toUsdAmount(Number.POSITIVE_INFINITY)).toEqual({ usd: MAX_USD_AMOUNT_STRING, clamped: true });
    expect(toUsdAmount(Number.NEGATIVE_INFINITY)).toEqual({ usd: '0.000000', clamped: true });
    expect(toUsdAmount(-3)).toEqual({ usd: '0.000000', clamped: true });
    for (const v of [Number.NaN, Infinity, -Infinity, -3, 1e21]) {
      expect(usdString(v)).toMatch(MONEY);
    }
  });

  it('describes the un-clamped magnitude for warning text', () => {
    // A clamped number understates by definition, so the warning must carry the
    // real one — including in exponential form.
    expect(describeUsd(10_000_000)).toBe('10000000');
    expect(describeUsd(1e22)).toBe('1e+22');
  });
});
