import { anthropicUsage, openaiResponsesUsage, bedrockUsage } from './usage.js';

describe('usage normalizers', () => {
  it('anthropic maps cache creation + read', () => {
    expect(anthropicUsage({ input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 3, cache_read_input_tokens: 2 })).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheCreationTokens: 3,
      cacheReadTokens: 2,
      reasoningTokens: 0,
    });
  });
  // SVC-BUG-037: cached_tokens ⊂ input_tokens for OpenAI, so the neutral
  // counters must SUBTRACT it to stay disjoint (Anthropic's already are).
  it('openai responses subtracts cached tokens from input (disjoint counters)', () => {
    expect(openaiResponsesUsage({ input_tokens: 20, output_tokens: 8, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 6 } })).toEqual({
      inputTokens: 16,
      outputTokens: 8,
      cacheReadTokens: 4,
      cacheCreationTokens: 0,
      reasoningTokens: 6,
    });
  });
  it('openai responses leaves input untouched when nothing was cached', () => {
    expect(openaiResponsesUsage({ input_tokens: 20, output_tokens: 8 })).toEqual({
      inputTokens: 20,
      outputTokens: 8,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
    });
  });
  it('openai responses floors input at 0 if a vendor payload reports cached > input', () => {
    expect(openaiResponsesUsage({ input_tokens: 3, output_tokens: 1, input_tokens_details: { cached_tokens: 9 } })).toEqual({
      inputTokens: 0,
      outputTokens: 1,
      cacheReadTokens: 9,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
    });
  });
  it('openai responses tolerates undefined usage', () => {
    expect(openaiResponsesUsage(undefined)).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 });
  });
  it('bedrock maps cacheRead/cacheWrite', () => {
    expect(bedrockUsage({ inputTokens: 30, outputTokens: 9, cacheReadInputTokens: 5, cacheWriteInputTokens: 7 })).toEqual({
      inputTokens: 30,
      outputTokens: 9,
      cacheReadTokens: 5,
      cacheCreationTokens: 7,
      reasoningTokens: 0,
    });
  });
  it('tolerates undefined usage', () => {
    expect(anthropicUsage(undefined)).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 });
  });
});

describe('openaiResponsesUsage — cache writes', () => {
  it('counts cache_write_tokens, which input_tokens includes, once and as cache creation', () => {
    const u = openaiResponsesUsage({ input_tokens: 10_000, output_tokens: 5, input_tokens_details: { cached_tokens: 2_000, cache_write_tokens: 3_000 } });
    expect(u).toMatchObject({ inputTokens: 5_000, cacheReadTokens: 2_000, cacheCreationTokens: 3_000 });
  });
});
