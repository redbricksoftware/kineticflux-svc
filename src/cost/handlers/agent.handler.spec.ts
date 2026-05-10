import { estimateAgentCost } from './agent.handler';
import { BOOTSTRAP_PRICING } from '../pricing-table';

describe('estimateAgentCost', () => {
  const haikuRate = BOOTSTRAP_PRICING['claude-haiku-4-5'];

  const lookupPricing = (id: string) => (BOOTSTRAP_PRICING as Record<string, { inputPerMtok: number; outputPerMtok: number }>)[id] ?? null;

  function call(overrides: Partial<Parameters<typeof estimateAgentCost>[0]> = {}) {
    return estimateAgentCost({
      contract: {
        kind: 'agent',
        modelFrom: { handleInput: 'llm' },
        promptInputs: ['input', 'systemPrompt'],
        iterationsFrom: 'maxIterations',
        expectedIterations: 3,
        toolGrowthFactor: 0.5,
      },
      modelId: 'claude-haiku-4-5',
      maxOutTokens: 1024,
      maxIterations: 5,
      // 1000 tokens (was 4000 chars / 4 in the old chars-based contract).
      baseTokens: 1000,
      lookupPricing,
      ...overrides,
    });
  }

  it('low = single iteration, no growth', () => {
    const r = call();
    const expected = (1000 * haikuRate.inputPerMtok) / 1e6 + (1024 * haikuRate.outputPerMtok) / 1e6;
    expect(parseFloat(r.lowUsd)).toBeCloseTo(expected, 8);
  });

  it('low ≤ expected ≤ high', () => {
    const r = call();
    expect(parseFloat(r.lowUsd)).toBeLessThanOrEqual(parseFloat(r.expectedUsd));
    expect(parseFloat(r.expectedUsd)).toBeLessThanOrEqual(parseFloat(r.highUsd));
  });

  it('clamps expectedIterations to maxIterations when expected > max', () => {
    const r = call({ maxIterations: 2 });
    const r2 = call({
      maxIterations: 2,
      contract: {
        kind: 'agent',
        modelFrom: { handleInput: 'llm' },
        promptInputs: [],
        iterationsFrom: 'n',
        expectedIterations: 2,
        toolGrowthFactor: 0.5,
      },
    });
    expect(r.expectedUsd).toEqual(r2.expectedUsd);
  });

  it('returns numeric(12,6)-stringified values with 6 decimal places', () => {
    const r = call();
    expect(r.lowUsd).toMatch(/^\d+\.\d{6}$/);
    expect(r.expectedUsd).toMatch(/^\d+\.\d{6}$/);
    expect(r.highUsd).toMatch(/^\d+\.\d{6}$/);
  });

  it('includes the 1.10× safety multiplier on high (reduced from 1.25 after tokenizer accuracy upgrade)', () => {
    const r = call({ maxIterations: 1 });
    const ratio = parseFloat(r.highUsd) / parseFloat(r.lowUsd);
    expect(ratio).toBeCloseTo(1.10, 4);
  });

  it('returns zeros + warning when modelId is null', () => {
    const r = call({ modelId: null });
    expect(r.lowUsd).toBe('0.000000');
    expect(r.expectedUsd).toBe('0.000000');
    expect(r.highUsd).toBe('0.000000');
    expect(r.warning).toMatch(/no LlmComponent connected/);
  });

  it('returns zeros + warning when modelId is unknown to the pricing table', () => {
    const r = call({ modelId: 'claude-foo' });
    expect(r.lowUsd).toBe('0.000000');
    expect(r.warning).toMatch(/unknown model/);
  });

  it('treats NaN / negative numeric inputs as zero (no NaN leakage to toFixed)', () => {
    const r = call({ baseTokens: NaN, maxOutTokens: -100 });
    expect(r.lowUsd).toMatch(/^\d+\.\d{6}$/);
    expect(r.expectedUsd).toMatch(/^\d+\.\d{6}$/);
    expect(r.highUsd).toMatch(/^\d+\.\d{6}$/);
    expect(parseFloat(r.lowUsd)).toBe(0);
  });
});
