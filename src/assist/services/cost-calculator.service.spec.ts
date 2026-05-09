import { CostCalculatorService } from './cost-calculator.service';
import { PricingCacheService } from '../../cost/pricing-cache.service';

function makeCache(): PricingCacheService {
  const table: Record<string, { inputPerMtok: number; outputPerMtok: number }> = {
    'claude-opus-4-7':   { inputPerMtok: 5.0,  outputPerMtok: 25.0 },
    'claude-sonnet-4-6': { inputPerMtok: 3.0,  outputPerMtok: 15.0 },
    'claude-haiku-4-5':  { inputPerMtok: 1.0,  outputPerMtok:  5.0 },
  };
  return {
    lookup: jest.fn((id: string) => table[id] ?? null),
    isKnown: jest.fn((id: string) => id in table),
    list: jest.fn(() => Object.entries(table).map(([id, p]) => ({ id, ...p }))),
  } as unknown as PricingCacheService;
}

describe('CostCalculatorService', () => {
  let svc: CostCalculatorService;
  beforeEach(() => {
    svc = new CostCalculatorService(makeCache());
  });

  it('returns numeric(12,6) string-encoded cost for known model', () => {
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
    expect(() => svc.calculate('claude-opus-4-7', 0, 40_000_000_000)).toThrow(/cost overflow for numeric\(12,6\)/);
  });

  it('isKnownModel returns true for claude-opus-4-7 and false for unknown', () => {
    expect(svc.isKnownModel('claude-opus-4-7')).toBe(true);
    expect(svc.isKnownModel('something-else')).toBe(false);
  });
});
