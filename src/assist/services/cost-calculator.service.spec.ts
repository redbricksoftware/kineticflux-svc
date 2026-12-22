import { CostCalculatorService } from './cost-calculator.service.js';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';
import type { ModelPricing } from '../../cost/pricing-table.js';

function makeCache(table: Record<string, ModelPricing>): PricingCacheService {
  return {
    lookup: jest.fn((id: string) => table[id] ?? null),
    isKnown: jest.fn((id: string) => id in table),
    list: jest.fn(() => Object.entries(table).map(([id, p]) => ({ id, inputPerMtok: p.inputPerMtok, outputPerMtok: p.outputPerMtok }))),
  } as unknown as PricingCacheService;
}

const FULL_PRICING: Record<string, ModelPricing> = {
  // Anthropic: full cache pricing.
  'claude-opus-5-6': { inputPerMtok: 15.0, outputPerMtok: 75.0, cacheCreationPerMtok: 18.75, cacheReadPerMtok: 1.5 },
  'claude-sonnet-5-6': { inputPerMtok: 3.0, outputPerMtok: 15.0, cacheCreationPerMtok: 3.75, cacheReadPerMtok: 0.3 },
  // OpenAI: cache-read only, no cache-creation.
  'gpt-6.2-sol': { inputPerMtok: 1.25, outputPerMtok: 10.0, cacheReadPerMtok: 0.125 },
  // Legacy: no cache fields at all.
  'legacy-model': { inputPerMtok: 2.0, outputPerMtok: 8.0 },
};

describe('CostCalculatorService', () => {
  let svc: CostCalculatorService;
  beforeEach(() => {
    svc = new CostCalculatorService(makeCache(FULL_PRICING));
  });

  describe('regression — pre-cache-pricing behavior', () => {
    it('zero cache tokens billed identically to old math', () => {
      const r = svc.calculate({
        modelId: 'claude-opus-5-6',
        inputTokens: 1000,
        outputTokens: 500,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      });
      // 1000 × $15/Mtok + 500 × $75/Mtok = $0.015 + $0.0375 = $0.0525
      expect(r.costUsd).toBe('0.052500');
    });

    it('legacy model with no cache fields bills identically when cache tokens are 0', () => {
      const r = svc.calculate({
        modelId: 'legacy-model',
        inputTokens: 1000,
        outputTokens: 500,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      });
      // 1000 × $2/Mtok + 500 × $8/Mtok = $0.002 + $0.004 = $0.006
      expect(r.costUsd).toBe('0.006000');
    });
  });

  describe('Anthropic prompt-cache discount', () => {
    it('charges separate rates for input, cacheCreation, cacheRead, and output', () => {
      const r = svc.calculate({
        modelId: 'claude-sonnet-5-6',
        inputTokens: 100, // $3/Mtok    → $0.000300
        cacheCreationTokens: 200, // $3.75/Mtok → $0.000750
        cacheReadTokens: 800, // $0.30/Mtok → $0.000240
        outputTokens: 50, // $15/Mtok   → $0.000750
      });
      // Total: 0.000300 + 0.000750 + 0.000240 + 0.000750 = 0.002040
      expect(r.costUsd).toBe('0.002040');
    });

    it('cache-read-dominated request is materially cheaper than base-rate billing', () => {
      const cached = svc.calculate({
        modelId: 'claude-sonnet-5-6',
        inputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 10_000,
        outputTokens: 0,
      });
      // 10_000 × $0.30/Mtok = $0.003
      expect(cached.costUsd).toBe('0.003000');

      // What the old (pre-discount) math would have produced:
      // 10_000 × $3/Mtok = $0.030
      // The new math is exactly 10× cheaper for pure cache-read traffic.
    });
  });

  describe('OpenAI cache-read with no cache-creation field', () => {
    it('cache-read uses discounted rate; cacheCreationTokens fall through to base-input rate via ?? fallback', () => {
      const r = svc.calculate({
        modelId: 'gpt-6.2-sol',
        inputTokens: 1000, // $1.25/Mtok  → $0.001250
        cacheCreationTokens: 500, // no field → falls to $1.25/Mtok → $0.000625
        cacheReadTokens: 2000, // $0.125/Mtok → $0.000250
        outputTokens: 100, // $10/Mtok    → $0.001000
      });
      // Total: 0.001250 + 0.000625 + 0.000250 + 0.001000 = 0.003125
      expect(r.costUsd).toBe('0.003125');
    });
  });

  describe('legacy model with all-null cache fields', () => {
    it('cache tokens fall through to base-input rate (input parity behavior)', () => {
      const r = svc.calculate({
        modelId: 'legacy-model',
        inputTokens: 100,
        cacheCreationTokens: 100,
        cacheReadTokens: 100,
        outputTokens: 0,
      });
      // All three input-side flows bill at $2/Mtok → 300 × $2/Mtok = $0.000600.
      expect(r.costUsd).toBe('0.000600');
    });
  });

  describe('error paths', () => {
    it('throws on unknown model', () => {
      expect(() =>
        svc.calculate({
          modelId: 'claude-mythical-99',
          inputTokens: 100,
          outputTokens: 100,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
        }),
      ).toThrow(/unknown model/i);
    });

    it('throws on cost >= 1_000_000 (numeric(12,6) overflow)', () => {
      expect(() =>
        svc.calculate({
          modelId: 'claude-opus-5-6',
          inputTokens: 0,
          outputTokens: 40_000_000_000,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
        }),
      ).toThrow(/cost overflow for numeric\(12,6\)/);
    });
  });

  describe('helpers', () => {
    it('handles all-zero tokens', () => {
      const r = svc.calculate({
        modelId: 'claude-opus-5-6',
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      });
      expect(r.costUsd).toBe('0.000000');
    });

    it('isKnownModel returns true for claude-opus-5-6 and false for unknown', () => {
      expect(svc.isKnownModel('claude-opus-5-6')).toBe(true);
      expect(svc.isKnownModel('something-else')).toBe(false);
    });
  });
});
