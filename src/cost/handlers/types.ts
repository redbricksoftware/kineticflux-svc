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
   * Pre-tokenized count of input tokens from prompt inputs that are listed in
   * `contract.cacheableInputs`. Zero when no cacheable inputs are configured.
   */
  cacheableTokens: number;
  /**
   * Pre-tokenized count of input tokens from prompt inputs NOT in
   * `contract.cacheableInputs`, plus tool tokens × toolGrowthFactor.
   * When no cache split applies (no `cacheableInputs` on the contract),
   * all tokens go here.
   */
  freshTokens: number;
  /**
   * Resolves a modelId to its pricing rates. Injected by the caller — the
   * production wiring uses `PricingCacheService.lookup`; tests pass a mock.
   * Returns `null` when the model is unknown (handler emits warning + zero cost).
   */
  lookupPricing: (modelId: string) => ModelPricing | null;
}
