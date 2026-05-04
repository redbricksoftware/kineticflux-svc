import { CostCalculatorService } from './cost-calculator.service';

describe('CostCalculatorService', () => {
  let svc: CostCalculatorService;
  beforeEach(() => {
    svc = new CostCalculatorService();
  });

  it('returns numeric(12,6) string-encoded cost for known model', () => {
    const r = svc.calculate('claude-opus-4-7', 1000, 500);
    expect(r.costUsd).toBe('0.052500');
  });

  it('throws on unknown model', () => {
    expect(() => svc.calculate('claude-mythical-99', 100, 100)).toThrow(/unknown model/i);
  });

  it('handles zero tokens', () => {
    const r = svc.calculate('claude-opus-4-7', 0, 0);
    expect(r.costUsd).toBe('0.000000');
  });

  it('isKnownModel returns true for claude-opus-4-7 and false for unknown', () => {
    expect(svc.isKnownModel('claude-opus-4-7')).toBe(true);
    expect(svc.isKnownModel('something-else')).toBe(false);
  });
});
