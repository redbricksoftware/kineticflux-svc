// svc/src/cost/handlers/types.ts
import type { ComponentCostContractDTO } from '@kineticflux/shared-dto/dist/cost/component-cost-contract.dto';
import type { ModelPricing } from '../pricing-table';

export interface CostRangeStringified {
  lowUsd: string;
  expectedUsd: string;
  highUsd: string;
  warning?: string;
}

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
   * Pre-tokenized sum of upstream non-handle input tokens whose names ∈
   * promptInputs, plus literal-input tokens (counted via js-tiktoken), plus
   * tools × growth (in tokens). Computed by `cost-estimator.service.ts` using
   * the encoding for `modelId`.
   */
  baseTokens: number;
  /**
   * Resolves a modelId to its pricing rates. Injected by the caller — the
   * production wiring uses `PricingCacheService.lookup`; tests pass a mock.
   * Returns `null` when the model is unknown (handler emits warning + zero cost).
   */
  lookupPricing: (modelId: string) => ModelPricing | null;
}
