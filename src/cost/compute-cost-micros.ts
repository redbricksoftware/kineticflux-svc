import type { ModelPricing } from './pricing-table';
import type { LlmUsageWireDTO } from '@kineticflux/shared-dto/dist/runs/runEvent.dto';

/**
 * Pure helper: compute display-precision (1e-6 USD) cost from token counts.
 *
 * USD/Mtok × tokens = micros directly because 1 USD = 1e6 micros and
 * 1 Mtok = 1e6 tokens — the conversion factors cancel. Cache rates default
 * to inputPerMtok when the model carries no published cache pricing
 * (e.g., OpenAI: cacheCreationPerMtok is undefined; full input rate applies).
 *
 * Returns a bigint to match the column type on flow_run_vertex_results.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md §6.5
 */
export function computeCostMicrosLocal(pricing: ModelPricing, u: LlmUsageWireDTO): bigint {
  const cacheCreationRate = pricing.cacheCreationPerMtok ?? pricing.inputPerMtok;
  const cacheReadRate = pricing.cacheReadPerMtok ?? pricing.inputPerMtok;
  return (
    BigInt(Math.round(u.inputTokens * pricing.inputPerMtok)) +
    BigInt(Math.round(u.outputTokens * pricing.outputPerMtok)) +
    BigInt(Math.round((u.cacheCreationTokens ?? 0) * cacheCreationRate)) +
    BigInt(Math.round((u.cacheReadTokens ?? 0) * cacheReadRate))
  );
}
