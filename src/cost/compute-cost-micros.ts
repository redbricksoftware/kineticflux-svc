import type { ModelPricing } from './pricing-table.js';
import type { LlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';

/** False when something the call used has no price: `computeCostMicrosLocal` counts that as 0. (web-928) */
export function isCostKnown(pricing: ModelPricing | null, u: LlmUsageWireDTO): boolean {
  const tokens = u.inputTokens + u.outputTokens + (u.cacheCreationTokens ?? 0) + (u.cacheReadTokens ?? 0);
  return (tokens === 0 || pricing !== null) && (!u.durationSec || pricing?.audioSecondMicros !== undefined) && (!u.characterCount || pricing?.charMicros !== undefined);
}

/**
 * Pure helper: compute display-precision (1e-6 USD) cost from token counts.
 *
 * USD/Mtok × tokens = micros directly because 1 USD = 1e6 micros and
 * 1 Mtok = 1e6 tokens — the conversion factors cancel. Cache rates default
 * to inputPerMtok when the model carries no published cache pricing
 * (e.g., OpenAI: cacheCreationPerMtok is undefined; full input rate applies).
 *
 * Non-token usage (STT durationSec, TTS characterCount) is costed via the
 * model's per-second / per-character micros rate when present; those rates are
 * already in micros-per-unit, so the product is micros directly (same as the
 * per-token terms). Token models carry no such rate → those terms are 0.
 *
 * Returns a bigint to match the column type on flow_run_vertex_results.
 *
 * Spec: meta/docs/superpowers/specs/2026-05-21-agent-runtime-cache-tokens-and-post-run-cost-design.md §6.5;
 * meta/todo_and_plans/_archive/2026-06-03-revenue-metering-completion-spec.md (STT/TTS).
 */
export function computeCostMicrosLocal(pricing: ModelPricing, u: LlmUsageWireDTO): bigint {
  const cacheCreationRate = pricing.cacheCreationPerMtok ?? pricing.inputPerMtok;
  const cacheReadRate = pricing.cacheReadPerMtok ?? pricing.inputPerMtok;
  const audioMicros = u.durationSec !== undefined && pricing.audioSecondMicros ? BigInt(Math.round(u.durationSec * pricing.audioSecondMicros)) : 0n;
  const charMicros = u.characterCount !== undefined && pricing.charMicros ? BigInt(Math.round(u.characterCount * pricing.charMicros)) : 0n;
  return (
    BigInt(Math.round(u.inputTokens * pricing.inputPerMtok)) +
    BigInt(Math.round(u.outputTokens * pricing.outputPerMtok)) +
    BigInt(Math.round((u.cacheCreationTokens ?? 0) * cacheCreationRate)) +
    BigInt(Math.round((u.cacheReadTokens ?? 0) * cacheReadRate)) +
    audioMicros +
    charMicros
  );
}
