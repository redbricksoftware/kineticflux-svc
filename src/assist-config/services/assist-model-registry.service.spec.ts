import { BadRequestException } from '@nestjs/common';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import type { PricingCacheService } from '../../cost/pricing-cache.service.js';
import { BOOTSTRAP_PRICING } from '../../cost/pricing-table.js';
import { AssistModelRegistryService } from './assist-model-registry.service.js';

type Prices = Record<string, { inputPerMtok: number; outputPerMtok: number }>;

function registry(table: Prices = BOOTSTRAP_PRICING): AssistModelRegistryService {
  return new AssistModelRegistryService({ lookup: (id: string) => table[id] ?? null } as unknown as PricingCacheService);
}

describe('AssistModelRegistryService', () => {
  it('offers exactly the eight current models, each with its provider and price', () => {
    expect(
      registry()
        .list()
        .map((m) => [m.provider, m.id, m.label, m.inputPricePerMTok, m.outputPricePerMTok]),
    ).toEqual([
      ['ANTHROPIC', 'claude-fable-5-2', 'Claude Fable 5.2', '8.000000', '40.000000'],
      ['ANTHROPIC', 'claude-opus-5-6', 'Claude Opus 5.6', '4.000000', '20.000000'],
      ['ANTHROPIC', 'claude-sonnet-5-6', 'Claude Sonnet 5.6', '2.000000', '10.000000'],
      ['ANTHROPIC', 'claude-haiku-5-5', 'Claude Haiku 5.5', '0.100000', '0.500000'],
      ['OPENAI', 'gpt-6.3-astra', 'GPT-6.3 Astra', '8.000000', '40.000000'],
      ['OPENAI', 'gpt-6.2-sol', 'GPT-6.2 Sol', '2.000000', '10.000000'],
      ['OPENAI', 'gpt-6.1-terra', 'GPT-6.1 Terra', '1.000000', '5.000000'],
      ['OPENAI', 'gpt-6-luna', 'GPT-6 Luna', '0.100000', '0.500000'],
    ]);
  });

  it('does not offer or accept a model the catalog cannot price', () => {
    const reg = registry({ 'claude-opus-5-6': { inputPerMtok: 4, outputPerMtok: 20 } });
    expect(reg.list().map((m) => m.id)).toEqual(['claude-opus-5-6']);
    expect(() => reg.assertKnown(AssistProviderENUM.OPENAI, 'gpt-6.2-sol')).toThrow(BadRequestException);
  });

  it('refuses a priced model that is not one of the eight', () => {
    const reg = registry({ 'claude-opus-4-8': { inputPerMtok: 5, outputPerMtok: 25 } });
    expect(reg.list()).toEqual([]);
    expect(() => reg.assertKnown(AssistProviderENUM.ANTHROPIC, 'claude-opus-4-8')).toThrow(BadRequestException);
  });

  it("refuses the other provider's model", () => {
    expect(() => registry().assertKnown(AssistProviderENUM.OPENAI, 'claude-opus-5-6')).toThrow(BadRequestException);
    expect(() => registry().assertKnown(AssistProviderENUM.ANTHROPIC, 'claude-opus-5-6')).not.toThrow();
  });
});
