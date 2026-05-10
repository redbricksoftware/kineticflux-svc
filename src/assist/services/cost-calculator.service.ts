import { Injectable } from '@nestjs/common';
import { PricingCacheService } from '../../cost/pricing-cache.service';

export interface CalculatedCost {
  costUsd: string; // numeric(12,6) string-encoded
}

export interface CalculateInput {
  modelId: string;
  inputTokens: number;          // freshly-counted input tokens (excludes cache hits/creations)
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

@Injectable()
export class CostCalculatorService {
  constructor(private readonly cache: PricingCacheService) {}

  calculate(input: CalculateInput): CalculatedCost {
    const p = this.cache.lookup(input.modelId);
    if (!p) throw new Error(`unknown model: ${input.modelId}`);

    // Per spec §3.4: cache fields fall through to base-input rate when null,
    // preserving pre-cache-pricing behavior for any model row without
    // published cache rates.
    const inputCost         = (input.inputTokens         / 1_000_000) * p.inputPerMtok;
    const cacheCreationCost = (input.cacheCreationTokens / 1_000_000) * (p.cacheCreationPerMtok ?? p.inputPerMtok);
    const cacheReadCost     = (input.cacheReadTokens     / 1_000_000) * (p.cacheReadPerMtok     ?? p.inputPerMtok);
    const outputCost        = (input.outputTokens        / 1_000_000) * p.outputPerMtok;
    const cost              = inputCost + cacheCreationCost + cacheReadCost + outputCost;

    if (cost >= 1_000_000) {
      throw new Error(`cost overflow for numeric(12,6): ${cost}`);
    }
    return { costUsd: cost.toFixed(6) };
  }

  isKnownModel(modelId: string): boolean {
    return this.cache.isKnown(modelId);
  }

  listModels(): Array<{ id: string; inputPerMtok: number; outputPerMtok: number }> {
    return this.cache.list();
  }
}
