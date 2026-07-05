import { emptyUsage, type LlmUsage } from './types.js';

/**
 * Per-vendor usage → neutral LlmUsage. Kept as pure functions so each vendor's
 * token-accounting shape is unit-testable in isolation. Feeds the existing
 * CostCalculatorService pipeline (input/output/cacheRead/cacheCreation);
 * reasoning tokens are a subset of output and billed as output.
 */

export function anthropicUsage(
  u: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | undefined,
): LlmUsage {
  return {
    ...emptyUsage(),
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheCreationTokens: u?.cache_creation_input_tokens ?? 0,
    cacheReadTokens: u?.cache_read_input_tokens ?? 0,
  };
}

export function openaiResponsesUsage(
  u: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number }; output_tokens_details?: { reasoning_tokens?: number } } | undefined,
): LlmUsage {
  return {
    ...emptyUsage(),
    inputTokens: u?.input_tokens ?? 0,
    outputTokens: u?.output_tokens ?? 0,
    cacheReadTokens: u?.input_tokens_details?.cached_tokens ?? 0,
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
