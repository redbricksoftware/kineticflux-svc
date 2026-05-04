import { CostCalculatorService } from './cost-calculator.service';

describe('CostCalculatorService', () => {
  let svc: CostCalculatorService;
  beforeEach(() => {
    svc = new CostCalculatorService();
  });

  it('returns numeric(12,6) string-encoded cost for known model', () => {
    // Opus 4.7: $5 / Mtok input, $25 / Mtok output (verified 2026-05-04).
    // 1000 input × $5e-6 + 500 output × $25e-6 = 0.005 + 0.0125 = 0.0175.
    const r = svc.calculate('claude-opus-4-7', 1000, 500);
    expect(r.costUsd).toBe('0.017500');
  });

  it('throws on unknown model', () => {
    expect(() => svc.calculate('claude-mythical-99', 100, 100)).toThrow(/unknown model/i);
  });

  it('handles zero tokens', () => {
    const r = svc.calculate('claude-opus-4-7', 0, 0);
    expect(r.costUsd).toBe('0.000000');
  });

  it('throws on cost >= 1_000_000 (numeric(12,6) overflow)', () => {
    // $25/Mtok output × 40_000_000_000 tokens → $1_000_000 exactly → overflow.
    expect(() => svc.calculate('claude-opus-4-7', 0, 40_000_000_000)).toThrow(
      /cost overflow for numeric\(12,6\)/,
    );
  });

  it('isKnownModel returns true for claude-opus-4-7 and false for unknown', () => {
    expect(svc.isKnownModel('claude-opus-4-7')).toBe(true);
    expect(svc.isKnownModel('something-else')).toBe(false);
  });
});
