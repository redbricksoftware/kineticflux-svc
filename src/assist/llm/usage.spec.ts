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
  it('openai responses maps cached + reasoning', () => {
    expect(openaiResponsesUsage({ input_tokens: 20, output_tokens: 8, input_tokens_details: { cached_tokens: 4 }, output_tokens_details: { reasoning_tokens: 6 } })).toEqual({
      inputTokens: 20,
      outputTokens: 8,
      cacheReadTokens: 4,
      cacheCreationTokens: 0,
      reasoningTokens: 6,
    });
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
