import { emptyUsage, type LlmUsage } from './types.js';

/**
 * Per-vendor usage → neutral LlmUsage. Kept as pure functions so each vendor's
 * token-accounting shape is unit-testable in isolation. Feeds the existing
 * CostCalculatorService pipeline (input/output/cacheRead/cacheCreation);
 * reasoning tokens are a subset of output and billed as output.
 */

export function anthropicUsage(u: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | undefined): LlmUsage {
  return {
    ...emptyUsage(),
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheCreationTokens: u?.cache_creation_input_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
  };
}

/**
 * SVC-BUG-037: OpenAI's `input_tokens_details.cached_tokens` is a SUBSET already
 * counted inside `input_tokens` — unlike Anthropic, whose `input_tokens` EXCLUDES
 * both cache-read and cache-creation. The neutral `LlmUsage` counters are defined
 * as DISJOINT (CostCalculator sums `inputCost + cacheReadCost` additively and
 * documents `inputTokens` as "excludes cache hits"), so mapping both fields
 * verbatim billed every cached token twice — over-accounting spend and tripping
 * budget caps early for OpenAI-backed orgs.
 *
 * Subtracting keeps the mapper's output disjoint like Anthropic's. `Math.max(0, …)`
 * guards a malformed vendor payload where cached > input (never observed, but a
 * negative token count would corrupt the cost math far more loudly than a zero).
 *
 * `cache_write_tokens` is a subset of `input_tokens` in the same way, and is
 * priced above plain input on every GPT-6 model.
 */
export function openaiResponsesUsage(u: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number }; output_tokens_details?: { reasoning_tokens?: number } } | undefined): LlmUsage {
  const rawInput = u?.input_tokens ?? 0;
  const cacheRead = u?.input_tokens_details?.cached_tokens ?? 0;
  const cacheWrite = u?.input_tokens_details?.cache_write_tokens ?? 0;
  return {
    ...emptyUsage(),
    inputTokens: Math.max(0, rawInput - cacheRead - cacheWrite),
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
    reasoningTokens: u?.output_tokens_details?.reasoning_tokens ?? 0,
  };
}

export function bedrockUsage(u: { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheWriteInputTokens?: number } | undefined): LlmUsage {
  return {
    ...emptyUsage(),
    inputTokens: u?.inputTokens ?? 0,
    outputTokens: u?.outputTokens ?? 0,
    cacheReadTokens: u?.cacheReadInputTokens ?? 0,
    cacheCreationTokens: u?.cacheWriteInputTokens ?? 0,
  };
}
