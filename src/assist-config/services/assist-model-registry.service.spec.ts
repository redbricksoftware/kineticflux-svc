import { CostCalculatorService } from '../../assist/services/cost-calculator.service';
import { PricingCacheService } from '../../cost/pricing-cache.service';
import { AssistModelRegistryService } from './assist-model-registry.service';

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

describe('AssistModelRegistryService', () => {
  it('returns curated list with display labels and prices', () => {
    const reg = new AssistModelRegistryService(new CostCalculatorService(makeCache()));
    const models = reg.list();
    expect(models.length).toBeGreaterThanOrEqual(3);
    const opus = models.find((m) => m.id === 'claude-opus-4-7');
    expect(opus).toEqual({
      id: 'claude-opus-4-7',
      label: expect.stringContaining('Opus'),
      inputPricePerMTok: '5.000000',
      outputPricePerMTok: '25.000000',
    });
  });
});
