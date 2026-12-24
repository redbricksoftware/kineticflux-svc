import { computeCostMicrosLocal, isCostKnown } from './compute-cost-micros.js';
import type { ModelPricing } from './pricing-table.js';
import type { LlmUsageWireDTO } from '@kineticflux/shared-dto/runs/runEvent.dto';

const sonnet: ModelPricing = {
  inputPerMtok: 3.0,
  outputPerMtok: 15.0,
  cacheCreationPerMtok: 3.75,
  cacheReadPerMtok: 0.3,
};
const gpt4o: ModelPricing = {
  inputPerMtok: 2.5,
  outputPerMtok: 10.0,
  cacheReadPerMtok: 1.25,
};

function usage(over: Partial<LlmUsageWireDTO> = {}): LlmUsageWireDTO {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    provider: 'anthropic',
    model: 'claude-sonnet-5-6',
    ...over,
  };
}

describe('computeCostMicrosLocal', () => {
  it('1000 input tokens at $3/Mtok → 3000 micros', () => {
    expect(computeCostMicrosLocal(sonnet, usage({ inputTokens: 1000 }))).toBe(3000n);
  });

  it('1000 output tokens at $15/Mtok → 15000 micros', () => {
    expect(computeCostMicrosLocal(sonnet, usage({ outputTokens: 1000 }))).toBe(15000n);
  });

  it('cacheCreation uses cacheCreationPerMtok when present', () => {
    expect(computeCostMicrosLocal(sonnet, usage({ cacheCreationTokens: 1000 }))).toBe(3750n);
  });

  it('cacheRead uses cacheReadPerMtok when present', () => {
    expect(computeCostMicrosLocal(sonnet, usage({ cacheReadTokens: 1000 }))).toBe(300n);
  });

  it('falls back to inputPerMtok when cacheCreationPerMtok is missing (OpenAI shape)', () => {
    expect(computeCostMicrosLocal(gpt4o, usage({ cacheCreationTokens: 1000 }))).toBe(2500n);
  });

  it('mixed usage sums all four components', () => {
    const result = computeCostMicrosLocal(
      sonnet,
      usage({
        inputTokens: 100,
        outputTokens: 200,
        cacheCreationTokens: 300,
        cacheReadTokens: 400,
      }),
    );
    // 100*3 + 200*15 + 300*3.75 + 400*0.3 = 300 + 3000 + 1125 + 120 = 4545
    expect(result).toBe(4545n);
  });

  it('rounds half-up via Math.round on each per-component product', () => {
    const tiny: ModelPricing = { inputPerMtok: 0.1, outputPerMtok: 0.1 };
    // 5 * 0.1 = 0.5 → Math.round = 1 micro
    expect(computeCostMicrosLocal(tiny, usage({ inputTokens: 5 }))).toBe(1n);
  });

  it('returns 0n on all-zero usage', () => {
    expect(computeCostMicrosLocal(sonnet, usage())).toBe(0n);
  });

  it('costs STT durationSec at the per-second micros rate (zero tokens)', () => {
    // whisper-1 local rate: 100 micros/sec. 600 s → 60000 micros ($0.06 = 6¢, matches token-svc).
    const whisper: ModelPricing = { inputPerMtok: 0, outputPerMtok: 0, audioSecondMicros: 100 };
    expect(computeCostMicrosLocal(whisper, usage({ provider: 'openai', model: 'whisper-1', durationSec: 600 }))).toBe(60000n);
  });

  it('costs fractional durationSec', () => {
    const whisper: ModelPricing = { inputPerMtok: 0, outputPerMtok: 0, audioSecondMicros: 100 };
    // 12.5 s × 100 = 1250 micros.
    expect(computeCostMicrosLocal(whisper, usage({ provider: 'openai', model: 'whisper-1', durationSec: 12.5 }))).toBe(1250n);
  });

  it('costs TTS characterCount at the per-character micros rate (zero tokens)', () => {
    // tts-1 local rate: 15 micros/char. 2000 chars → 30000 micros ($0.03 = 3¢).
    const tts: ModelPricing = { inputPerMtok: 0, outputPerMtok: 0, charMicros: 15 };
    expect(computeCostMicrosLocal(tts, usage({ provider: 'openai', model: 'tts-1', characterCount: 2000 }))).toBe(30000n);
  });

  it('ignores durationSec/characterCount for a token model with no such rate', () => {
    expect(computeCostMicrosLocal(sonnet, usage({ inputTokens: 1000, durationSec: 999, characterCount: 999 }))).toBe(3000n);
  });
});

describe('isCostKnown', () => {
  const speech: ModelPricing = { inputPerMtok: 0, outputPerMtok: 0, audioSecondMicros: 100 };
  it.each([
    ['no price at all', null, usage({ inputTokens: 1 }), false],
    ['no price, for a call that used nothing', null, usage(), true],
    ['a price for tokens', sonnet, usage({ inputTokens: 1 }), true],
    ['seconds of speech with a price', speech, usage({ durationSec: 3 }), true],
    ['seconds of speech, where only tokens have a price', sonnet, usage({ durationSec: 3 }), false],
    ['characters, where only seconds have a price', speech, usage({ characterCount: 3 }), false],
  ])('%s', (_what, pricing, u, known) => {
    expect(isCostKnown(pricing, u)).toBe(known);
  });
});
