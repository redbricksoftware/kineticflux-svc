import { Injectable } from '@nestjs/common';

interface ModelPricing {
  inputPerMtok: number;
  outputPerMtok: number;
}

// Verified 2026-05-04 against https://platform.claude.com/docs/en/about-claude/pricing.
// Note: this calculator currently uses BASE INPUT pricing only — it does NOT
// discount cache reads ($0.50 / Mtok = 0.1× base) even though AssistService
// caches the system prompt via `cache_control: { type: 'ephemeral' }`. That
// means actual Anthropic billing is lower than what we record here whenever
// the system prompt is cache-hit. Tightening this is queued (followups doc:
// "Cost across logical turn for form-prompt round-trips" + future work to
// thread Anthropic's `cache_creation_input_tokens` / `cache_read_input_tokens`
// fields through the dispatch loop). Until then, our recorded cost is a
// conservative upper bound, not exact.
const PRICING: Record<string, ModelPricing> = {
  'claude-opus-4-7': { inputPerMtok: 5.0, outputPerMtok: 25.0 },
  'claude-sonnet-4-6': { inputPerMtok: 3.0, outputPerMtok: 15.0 },
  'claude-haiku-4-5': { inputPerMtok: 1.0, outputPerMtok: 5.0 },
};

export interface CalculatedCost {
  costUsd: string; // numeric(12,6) string-encoded
}

@Injectable()
export class CostCalculatorService {
  calculate(modelId: string, inputTokens: number, outputTokens: number): CalculatedCost {
    const p = PRICING[modelId];
    if (!p) throw new Error(`unknown model: ${modelId}`);
    const cost = (inputTokens / 1_000_000) * p.inputPerMtok + (outputTokens / 1_000_000) * p.outputPerMtok;
    if (cost >= 1_000_000) {
      throw new Error(`cost overflow for numeric(12,6): ${cost}`);
    }
    return { costUsd: cost.toFixed(6) };
  }

  isKnownModel(modelId: string): boolean {
    return Boolean(PRICING[modelId]);
  }

  listModels(): Array<{ id: string; inputPerMtok: number; outputPerMtok: number }> {
    return Object.entries(PRICING).map(([id, p]) => ({ id, inputPerMtok: p.inputPerMtok, outputPerMtok: p.outputPerMtok }));
  }
}
