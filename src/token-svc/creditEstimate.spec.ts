import { MICRO_CENTS_PER_CENT, MICRO_CREDITS_PER_CREDIT, platformCreditsMicroForCostCents, roundDivHalfUp } from './creditEstimate.js';

/**
 * These cases are the CONTRACT with token-svc's PLATFORM arm
 * (`UsageService.record`: `roundDiv(costCents * MICROS_PER_CENT *
 * MICRO_CREDITS_PER_CREDIT, peg)`). If token-svc changes how it prices a
 * PLATFORM charge, svc's pre-flight hold stops matching the charge it is
 * holding for, and these tests are where that shows up.
 */
describe('platformCreditsMicroForCostCents', () => {
  it('uses the same scale constants token-svc does', () => {
    expect(MICRO_CENTS_PER_CENT).toBe(1_000_000n);
    expect(MICRO_CREDITS_PER_CREDIT).toBe(1_000_000n);
  });

  it('a peg of 1_000_000 micro-cents (1 credit = 1 cent) makes credits and cents 1:1', () => {
    // 25 cents / (1 cent per credit) = 25 credits = 25_000_000 micro-credits.
    expect(platformCreditsMicroForCostCents(25n, 1_000_000n)).toBe(25_000_000n);
  });

  it('a peg of 100_000 micro-cents (1 credit = 0.1 cent) makes one cent ten credits', () => {
    expect(platformCreditsMicroForCostCents(1n, 100_000n)).toBe(10_000_000n);
  });

  it('a peg of 10_000_000 micro-cents (1 credit = 10 cents) makes ten cents one credit', () => {
    expect(platformCreditsMicroForCostCents(10n, 10_000_000n)).toBe(1_000_000n);
  });

  it('reproduces token-svc’s expression exactly for an awkward peg', () => {
    const costCents = 37n;
    const peg = 2_345_678n;
    const expected = roundDivHalfUp(costCents * MICRO_CENTS_PER_CENT * MICRO_CREDITS_PER_CREDIT, peg);
    expect(platformCreditsMicroForCostCents(costCents, peg)).toBe(expected);
  });

  it('a zero cost is a zero charge', () => {
    expect(platformCreditsMicroForCostCents(0n, 1_000_000n)).toBe(0n);
  });

  it('throws on a non-positive peg rather than dividing by zero (token-svc 400s on the same input)', () => {
    expect(() => platformCreditsMicroForCostCents(1n, 0n)).toThrow();
    expect(() => platformCreditsMicroForCostCents(1n, -1n)).toThrow();
  });

  it('throws on a negative cost', () => {
    expect(() => platformCreditsMicroForCostCents(-1n, 1_000_000n)).toThrow();
  });
});

describe('roundDivHalfUp — mirrors token-svc credit.helpers.roundDiv', () => {
  it.each([
    [10n, 4n, 3n], // 2.5 → 3 (half rounds UP, not to even)
    [9n, 4n, 2n], // 2.25 → 2
    [11n, 4n, 3n], // 2.75 → 3
    [0n, 5n, 0n],
    [7n, 1n, 7n],
  ])('roundDivHalfUp(%s, %s) = %s', (numer, denom, expected) => {
    expect(roundDivHalfUp(numer, denom)).toBe(expected);
  });

  it('rejects a non-positive denominator and a negative numerator, exactly as token-svc does', () => {
    expect(() => roundDivHalfUp(1n, 0n)).toThrow();
    expect(() => roundDivHalfUp(-1n, 1n)).toThrow();
  });
});
