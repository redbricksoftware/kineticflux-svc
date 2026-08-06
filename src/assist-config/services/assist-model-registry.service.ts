import { BadRequestException, Injectable } from '@nestjs/common';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';

const LABELS: Record<string, string> = {
  'claude-opus-4-8': 'Claude Opus 4.8',
  'claude-sonnet-5': 'Claude Sonnet 5',
  'claude-haiku-4-5': 'Claude Haiku 4.5',
  'claude-fable-5': 'Claude Fable 5',
};

export interface AssistModelEntry {
  id: string;
  label: string;
  inputPricePerMTok: string; // numeric(12,6) string-encoded
  outputPricePerMTok: string;
}

@Injectable()
export class AssistModelRegistryService {
  constructor(private readonly cache: PricingCacheService) {}

  list(): AssistModelEntry[] {
    // Curated: only the current Assist lineup (LABELS is the allow-list) is
    // offered in the picker, even though the pricing catalog also carries
    // superseded Claude versions, dormant non-Anthropic rows (OpenAI/Gemini),
    // and STT/TTS/embedding models. A catalog model with no LABELS entry is
    // priceable but not an Assist option.
    return this.cache
      .list()
      .filter((m) => m.id in LABELS)
      .map((m) => ({
        id: m.id,
        label: LABELS[m.id],
        inputPricePerMTok: m.inputPerMtok.toFixed(6),
        outputPricePerMTok: m.outputPerMtok.toFixed(6),
      }));
  }

  isKnown(modelId: string): boolean {
    return this.cache.isKnown(modelId);
  }

  /**
   * Single enforcement point for "is this modelId something we can price".
   * Every write path that persists an Assist modelId (platform/org/user
   * config) must call this — an uncatalogued modelId never appears in
   * PricingCacheService's snapshot, so estimateTurnCostCents silently prices
   * it at $0 and a PLATFORM-funded turn takes no credit hold. Centralized
   * here (rather than each caller re-deriving the message) so the three
   * call sites can't drift on wording or on which registry method they check.
   */
  assertKnown(modelId: string): void {
    if (!this.isKnown(modelId)) {
      throw new BadRequestException(`Unknown Assist modelId '${modelId}' — not present in the pricing catalog`);
    }
  }
}
