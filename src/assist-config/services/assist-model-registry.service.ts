import { Injectable } from '@nestjs/common';
import { CostCalculatorService } from '../../assist/services/cost-calculator.service';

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
  constructor(private readonly cost: CostCalculatorService) {}

  list(): AssistModelEntry[] {
    return this.cost.listModels().map((m) => ({
      id: m.id,
      label: LABELS[m.id] ?? m.id,
      inputPricePerMTok: m.inputPerMtok.toFixed(6),
      outputPricePerMTok: m.outputPerMtok.toFixed(6),
    }));
  }

  isKnown(modelId: string): boolean {
    return this.cost.isKnownModel(modelId);
  }
}
