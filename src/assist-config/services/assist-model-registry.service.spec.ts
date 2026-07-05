import { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { AssistModelRegistryService } from './assist-model-registry.service.js';

function makeCache(): PricingCacheService {
  // Includes a superseded Claude version and a non-Anthropic row that are
  // priceable but NOT curated Assist options, so list() must exclude them.
  const table: Record<string, { inputPerMtok: number; outputPerMtok: number }> = {
    'claude-opus-4-8': { inputPerMtok: 5.0, outputPerMtok: 25.0 },
    'claude-sonnet-5': { inputPerMtok: 3.0, outputPerMtok: 15.0 },
    'claude-haiku-4-5': { inputPerMtok: 1.0, outputPerMtok: 5.0 },
    'claude-fable-5': { inputPerMtok: 10.0, outputPerMtok: 50.0 },
    'claude-opus-4-7': { inputPerMtok: 5.0, outputPerMtok: 25.0 }, // superseded — not curated
    'gpt-5': { inputPerMtok: 1.25, outputPerMtok: 10.0 }, // dormant OpenAI — not curated
  };
  return {
    lookup: jest.fn((id: string) => table[id] ?? null),
    isKnown: jest.fn((id: string) => id in table),
    list: jest.fn(() => Object.entries(table).map(([id, p]) => ({ id, ...p }))),
  } as unknown as PricingCacheService;
}

describe('AssistModelRegistryService', () => {
  it('returns the curated lineup with display labels and prices', () => {
    const reg = new AssistModelRegistryService(makeCache());
    const models = reg.list();
    const opus = models.find((m) => m.id === 'claude-opus-4-8');
    expect(opus).toBeDefined();
    expect(opus?.label).toBe('Claude Opus 4.8');
    expect(opus?.inputPricePerMTok).toBe('5.000000');
    expect(opus?.outputPricePerMTok).toBe('25.000000');
    expect(models.map((m) => m.id)).toEqual(
      expect.arrayContaining(['claude-opus-4-8', 'claude-sonnet-5', 'claude-haiku-4-5', 'claude-fable-5']),
    );
  });

  it('excludes catalog models that are not in the curated allow-list', () => {
    const reg = new AssistModelRegistryService(makeCache());
    const ids = reg.list().map((m) => m.id);
    // Superseded Claude versions and dormant non-Anthropic rows are priceable
    // but must not be offered as Assist options.
    expect(ids).not.toContain('claude-opus-4-7');
    expect(ids).not.toContain('gpt-5');
  });
});
