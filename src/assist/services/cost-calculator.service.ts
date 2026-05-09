import { Injectable } from '@nestjs/common';
import { PricingCacheService } from '../../cost/pricing-cache.service';

export interface CalculatedCost {
  costUsd: string; // numeric(12,6) string-encoded
}

@Injectable()
export class CostCalculatorService {
  constructor(private readonly cache: PricingCacheService) {}

  calculate(modelId: string, inputTokens: number, outputTokens: number): CalculatedCost {
    const p = this.cache.lookup(modelId);
    if (!p) throw new Error(`unknown model: ${modelId}`);
    const cost = (inputTokens / 1_000_000) * p.inputPerMtok + (outputTokens / 1_000_000) * p.outputPerMtok;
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
