import { estimateAgentCost } from './agent.handler.js';
import { BOOTSTRAP_PRICING } from '../pricing-table.js';

describe('estimateAgentCost', () => {
  const haikuRate = BOOTSTRAP_PRICING['claude-haiku-4-5'];

  const lookupPricing = (id: string) => (BOOTSTRAP_PRICING as Record<string, { inputPerMtok: number; outputPerMtok: number; cacheCreationPerMtok?: number; cacheReadPerMtok?: number }>)[id] ?? null;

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
      // 1000 tokens split: 0 cacheable, 1000 fresh (no cache contract on this test group).
      cacheableTokens: 0,
      freshTokens: 1000,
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
    expect(ratio).toBeCloseTo(1.1, 4);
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
    const r = call({ cacheableTokens: NaN, freshTokens: NaN, maxOutTokens: -100 });
    expect(r.lowUsd).toMatch(/^\d+\.\d{6}$/);
    expect(r.expectedUsd).toMatch(/^\d+\.\d{6}$/);
    expect(r.highUsd).toMatch(/^\d+\.\d{6}$/);
    expect(parseFloat(r.lowUsd)).toBe(0);
  });

  it('clamps a cost past numeric(12,6) instead of throwing (it used to 500 the request)', () => {
    // 200 billion input tokens is not a real prompt, but the Loop multiplier can
    // reach the same magnitude, and it runs AFTER this handler — so the two must
    // share one policy or the "protection" only covers half the arithmetic.
    // 4 iterations at 1.0/Mtok with 0.5 growth: 200K+300K+400K+500K = $1.4M,
    // ×1.1 safety = $1,540,000.022528 high.
    expect(() => call({ freshTokens: 2e11, maxIterations: 4 })).not.toThrow();
    const r = call({ freshTokens: 2e11, maxIterations: 4 });
    expect(r.highUsd).toBe('999999.999999');
    expect(r.expectedUsd).toMatch(/^\d+(\.\d+)?$/);
    expect(r.warning).toMatch(/exceeds the 999999\.999999 reporting ceiling/);
    // The clamped value understates by design; the real magnitude is in the text.
    expect(r.warning).toContain('1540000');
  });

  it('bounds the simulated iteration count so an absurd maxIterations cannot spin the request', () => {
    const started = Date.now();
    const r = call({ maxIterations: 1_000_000_000 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(r.warning).toMatch(/simulation ceiling/);
    // 10,000 simulated iterations, not 1e9 — and still a valid money string.
    expect(r.highUsd).toMatch(/^\d+(\.\d+)?$/);
  });

  it('leaves an in-range cost unclamped and unwarned (negative control)', () => {
    const r = call({ maxIterations: 100 });
    expect(r.warning).toBeUndefined();
    expect(parseFloat(r.highUsd)).toBeLessThan(999_999.999999);
  });
});

describe('estimateAgentCost — Anthropic cache split', () => {
  const anthropicPricing = {
    inputPerMtok: 3.0,
    outputPerMtok: 15.0,
    cacheCreationPerMtok: 3.75,
    cacheReadPerMtok: 0.3,
  };

  it('bills cacheableTokens at creation rate on iter 0, read rate on iters 1+', () => {
    const cost = estimateAgentCost({
      contract: {
        kind: 'agent',
        modelFrom: { handleInput: 'llm' },
        promptInputs: ['input', 'systemPrompt'],
        iterationsFrom: 'maxIterations',
        expectedIterations: 3,
        toolGrowthFactor: 0,
        cacheableInputs: ['systemPrompt'],
        providerCacheable: 'anthropic-explicit',
      },
      modelId: 'claude-sonnet-4-6',
      maxOutTokens: 100,
      maxIterations: 3,
      cacheableTokens: 1000,
      freshTokens: 500,
      lookupPricing: () => anthropicPricing,
    });
    expect(parseFloat(cost.expectedUsd)).toBeCloseTo(0.01335, 5);
    expect(parseFloat(cost.lowUsd)).toBeCloseTo(0.00675, 5);
  });

  it('falls back to existing math when cacheableInputs is undefined', () => {
    const cost = estimateAgentCost({
      contract: {
        kind: 'agent',
        modelFrom: { handleInput: 'llm' },
        promptInputs: ['input', 'systemPrompt'],
        iterationsFrom: 'maxIterations',
        expectedIterations: 3,
        toolGrowthFactor: 0,
      },
      modelId: 'claude-sonnet-4-6',
      maxOutTokens: 100,
      maxIterations: 3,
      cacheableTokens: 0,
      freshTokens: 1500,
      lookupPricing: () => anthropicPricing,
    });
    expect(parseFloat(cost.expectedUsd)).toBeCloseTo(0.018, 5);
  });

  it('falls back to existing math for OpenAI even when contract requests cache', () => {
    const openaiPricing = { inputPerMtok: 1.25, outputPerMtok: 10.0, cacheReadPerMtok: 0.125 };
    const cost = estimateAgentCost({
      contract: {
        kind: 'agent',
        modelFrom: { handleInput: 'llm' },
        promptInputs: ['input', 'systemPrompt'],
        iterationsFrom: 'maxIterations',
        expectedIterations: 2,
        toolGrowthFactor: 0,
        cacheableInputs: ['systemPrompt'],
        providerCacheable: 'anthropic-explicit',
      },
      modelId: 'gpt-5',
      maxOutTokens: 100,
      maxIterations: 2,
      cacheableTokens: 1000,
      freshTokens: 500,
      lookupPricing: () => openaiPricing,
    });
    expect(parseFloat(cost.expectedUsd)).toBeCloseTo(0.00575, 5);
  });

  it('skips cache split when cacheableTokens is 0', () => {
    const cost = estimateAgentCost({
      contract: {
        kind: 'agent',
        modelFrom: { handleInput: 'llm' },
        promptInputs: ['input', 'systemPrompt'],
        iterationsFrom: 'maxIterations',
        expectedIterations: 2,
        toolGrowthFactor: 0,
        cacheableInputs: ['systemPrompt'],
        providerCacheable: 'anthropic-explicit',
      },
      modelId: 'claude-sonnet-4-6',
      maxOutTokens: 100,
      maxIterations: 2,
      cacheableTokens: 0,
      freshTokens: 1500,
      lookupPricing: () => anthropicPricing,
    });
    expect(parseFloat(cost.expectedUsd)).toBeCloseTo(0.012, 5);
  });
});
