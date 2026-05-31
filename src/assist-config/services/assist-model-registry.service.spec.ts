import { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { AssistModelRegistryService } from './assist-model-registry.service.js';

function makeCache(): PricingCacheService {
  const table: Record<string, { inputPerMtok: number; outputPerMtok: number }> = {
    'claude-opus-4-7': { inputPerMtok: 5.0, outputPerMtok: 25.0 },
    'claude-sonnet-4-6': { inputPerMtok: 3.0, outputPerMtok: 15.0 },
    'claude-haiku-4-5': { inputPerMtok: 1.0, outputPerMtok: 5.0 },
  };
  return {
    lookup: jest.fn((id: string) => table[id] ?? null),
    isKnown: jest.fn((id: string) => id in table),
    list: jest.fn(() => Object.entries(table).map(([id, p]) => ({ id, ...p }))),
  } as unknown as PricingCacheService;
}

describe('AssistModelRegistryService', () => {
  it('returns curated list with display labels and prices', () => {
    const reg = new AssistModelRegistryService(makeCache());
    const models = reg.list();
    expect(models.length).toBeGreaterThanOrEqual(3);
    const opus = models.find((m) => m.id === 'claude-opus-4-7');
    expect(opus).toBeDefined();
    expect(opus?.id).toBe('claude-opus-4-7');
    expect(opus?.label).toContain('Opus');
    expect(opus?.inputPricePerMTok).toBe('5.000000');
    expect(opus?.outputPricePerMTok).toBe('25.000000');
  });
});
