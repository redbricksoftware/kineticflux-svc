import { Injectable } from '@nestjs/common';
import { BOOTSTRAP_PRICING } from '../../cost/pricing-table';

export interface CalculatedCost {
  costUsd: string; // numeric(12,6) string-encoded
}

@Injectable()
export class CostCalculatorService {
  calculate(modelId: string, inputTokens: number, outputTokens: number): CalculatedCost {
    const p = BOOTSTRAP_PRICING[modelId];
    if (!p) throw new Error(`unknown model: ${modelId}`);
    const cost = (inputTokens / 1_000_000) * p.inputPerMtok + (outputTokens / 1_000_000) * p.outputPerMtok;
    if (cost >= 1_000_000) {
      throw new Error(`cost overflow for numeric(12,6): ${cost}`);
    }
    return { costUsd: cost.toFixed(6) };
  }

  isKnownModel(modelId: string): boolean {
    return Boolean(BOOTSTRAP_PRICING[modelId]);
  }

  listModels(): Array<{ id: string; inputPerMtok: number; outputPerMtok: number }> {
    return Object.entries(BOOTSTRAP_PRICING).map(([id, p]) => ({ id, inputPerMtok: p.inputPerMtok, outputPerMtok: p.outputPerMtok }));
  }
}
