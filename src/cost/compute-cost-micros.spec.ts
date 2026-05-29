import { computeCostMicrosLocal } from './compute-cost-micros.js';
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
    model: 'claude-sonnet-4-6',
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
});
