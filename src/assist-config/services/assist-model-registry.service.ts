import { BadRequestException, Injectable } from '@nestjs/common';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';

/** Every hosted model Assist offers. Ollama models are whatever the server has, so they are not listed. */
const ASSIST_MODELS: ReadonlyArray<{ id: string; label: string; provider: AssistProviderENUM }> = [
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', provider: AssistProviderENUM.ANTHROPIC },
  { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', provider: AssistProviderENUM.ANTHROPIC },
  { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', provider: AssistProviderENUM.ANTHROPIC },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: AssistProviderENUM.ANTHROPIC },
  { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', provider: AssistProviderENUM.OPENAI },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', provider: AssistProviderENUM.OPENAI },
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', provider: AssistProviderENUM.OPENAI },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', provider: AssistProviderENUM.OPENAI },
];

export interface AssistModelEntry {
  id: string;
  label: string;
  provider: AssistProviderENUM;
  inputPricePerMTok: string; // numeric(12,6) string-encoded
  outputPricePerMTok: string;
}

@Injectable()
export class AssistModelRegistryService {
  constructor(private readonly cache: PricingCacheService) {}

  /** The models above that the pricing catalog can price. */
  list(): AssistModelEntry[] {
    return ASSIST_MODELS.flatMap((m) => {
      const price = this.cache.lookup(m.id);
      return price ? [{ ...m, inputPricePerMTok: price.inputPerMtok.toFixed(6), outputPricePerMTok: price.outputPerMtok.toFixed(6) }] : [];
    });
  }

  /**
   * Single enforcement point for "can Assist run this model with this provider".
   * Every write path that persists an Assist modelId (platform/org/user config)
   * must call this. The price is part of it: a model without one is estimated at
   * $0, so a PLATFORM-funded turn would take no credit hold.
   */
  assertKnown(provider: AssistProviderENUM, modelId: string): void {
    if (!this.list().some((m) => m.id === modelId && m.provider === provider)) {
      throw new BadRequestException(`Unknown Assist modelId '${modelId}' for provider ${provider}`);
    }
  }
}

/**
 * A stored key belongs to one vendor. Without this check, changing only the
 * provider would send the old vendor's key to the new vendor.
 */
export function assertKeyForProviderChange(existing: { provider: AssistProviderENUM; hasKey: boolean } | null, provider: AssistProviderENUM | undefined, newKey: string | undefined): void {
  if (existing?.hasKey && !newKey && provider !== AssistProviderENUM.OLLAMA && provider !== existing.provider) {
    throw new BadRequestException('A new API key is required when changing provider');
  }
}
