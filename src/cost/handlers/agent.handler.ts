// svc/src/cost/handlers/agent.handler.ts
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/dist/cost/component-cost-contract.dto';
import { lookupPricing } from '../pricing-table';

const SAFETY_MULTIPLIER_HIGH = 1.25;

export interface AgentHandlerInput {
  /** The Agent's costContract (already narrowed by the dispatcher). */
  contract: Extract<ComponentCostContractDTO, { kind: 'agent' }>;
  /** Resolved model id from the upstream LlmComponent; null when unresolved. */
  modelId: string | null;
  /** maxTokens from the upstream LlmClient (or default 4096). */
  maxOutTokens: number;
  /** Resolved maxIterations from the Agent vertex inputs. */
  maxIterations: number;
  /**
   * Sum of upstream non-handle input sizes whose names ∈ promptInputs, plus
   * literal-input lengths, plus tools × growth.
   */
  baseChars: number;
}

export interface CostRangeStringified {
  lowUsd: string;
  expectedUsd: string;
  highUsd: string;
  warning?: string;
}

export function estimateAgentCost(input: AgentHandlerInput): CostRangeStringified {
  const pricing = input.modelId ? lookupPricing(input.modelId) : null;
  if (!pricing) {
    return {
      lowUsd: '0.000000',
      expectedUsd: '0.000000',
      highUsd: '0.000000',
      warning: input.modelId
        ? `unknown model '${input.modelId}'; cost not estimated`
        : 'no LlmComponent connected; cost not estimated',
    };
  }

  const baseTokens = input.baseChars / 4;
  const maxOut = input.maxOutTokens;
  const itersMax = Math.max(0, Math.floor(input.maxIterations));
  const itersExp = Math.min(input.contract.expectedIterations, itersMax);
  const growth = input.contract.toolGrowthFactor;

  const lowTokens = baseTokens;
  const low = (lowTokens * pricing.inputPerMtok) / 1e6 + (maxOut * pricing.outputPerMtok) / 1e6;

  let expected = 0;
  for (let i = 0; i < itersExp; i++) {
    const ctxTokens = baseTokens * (1 + growth * i);
    expected += (ctxTokens * pricing.inputPerMtok) / 1e6 + (maxOut * pricing.outputPerMtok) / 1e6;
  }

  let highRaw = 0;
  for (let i = 0; i < itersMax; i++) {
    const ctxTokens = baseTokens * (1 + growth * i);
    highRaw += (ctxTokens * pricing.inputPerMtok) / 1e6 + (maxOut * pricing.outputPerMtok) / 1e6;
  }
  const high = highRaw * SAFETY_MULTIPLIER_HIGH;

  if (high >= 1_000_000) throw new Error(`cost overflow for numeric(12,6): ${high}`);

  return {
    lowUsd: low.toFixed(6),
    expectedUsd: expected.toFixed(6),
    highUsd: high.toFixed(6),
  };
}
