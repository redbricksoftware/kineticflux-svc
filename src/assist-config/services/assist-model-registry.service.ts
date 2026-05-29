import { Injectable } from '@nestjs/common';
import { PricingCacheService } from '../../cost/pricing-cache.service.js';

const LABELS: Record<string, string> = {
  'claude-opus-4-7': 'Claude Opus 4.7',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6',
  'claude-haiku-4-5': 'Claude Haiku 4.5',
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
    return this.cache.list().map((m) => ({
      id: m.id,
      label: LABELS[m.id] ?? m.id,
      inputPricePerMTok: m.inputPerMtok.toFixed(6),
      outputPricePerMTok: m.outputPerMtok.toFixed(6),
    }));
  }

  isKnown(modelId: string): boolean {
    return this.cache.isKnown(modelId);
  }
}
