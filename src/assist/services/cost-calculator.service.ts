import { Injectable } from '@nestjs/common';

interface ModelPricing {
  inputPerMtok: number;
  outputPerMtok: number;
}

const PRICING: Record<string, ModelPricing> = {
  // VERIFY before ship — pricing per Mtok input/output as of plan authoring date
  'claude-opus-4-7': { inputPerMtok: 15.0, outputPerMtok: 75.0 },
};

export interface CalculatedCost {
  costUsd: string; // numeric(12,6) string-encoded
}

@Injectable()
export class CostCalculatorService {
  calculate(modelId: string, inputTokens: number, outputTokens: number): CalculatedCost {
    const p = PRICING[modelId];
    if (!p) throw new Error(`unknown model: ${modelId}`);
    const cost =
      (inputTokens / 1_000_000) * p.inputPerMtok +
      (outputTokens / 1_000_000) * p.outputPerMtok;
    return { costUsd: cost.toFixed(6) };
  }

  isKnownModel(modelId: string): boolean {
    return Boolean(PRICING[modelId]);
  }
}
