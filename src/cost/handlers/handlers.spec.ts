import { estimateLlmHandleCost } from './llm-handle.handler.js';
import { estimateToolCost } from './tool.handler.js';
import { estimatePassthroughCost } from './passthrough.handler.js';
import { estimateApiCallCost } from './api-call.handler.js';

const ZERO = { lowUsd: '0.000000', expectedUsd: '0.000000', highUsd: '0.000000' };

describe('zero-cost handlers', () => {
  it('llmHandle is zero', () => expect(estimateLlmHandleCost()).toEqual(ZERO));
  it('tool is zero', () => expect(estimateToolCost()).toEqual(ZERO));
  it('passthrough is zero', () => expect(estimatePassthroughCost()).toEqual(ZERO));
});

describe('estimateApiCallCost', () => {
  it('formats integer micro-USD into a 6-dp USD string in all three positions', () => {
    // 10_000 micro-USD = $0.010000
    expect(estimateApiCallCost({ pricePerCallMicros: '10000' })).toEqual({
      lowUsd: '0.010000',
      expectedUsd: '0.010000',
      highUsd: '0.010000',
    });
    // 1_000_000 micro-USD = $1.000000 (exercises the dollars/frac split)
    expect(estimateApiCallCost({ pricePerCallMicros: '1000000' })).toEqual({
      lowUsd: '1.000000',
      expectedUsd: '1.000000',
      highUsd: '1.000000',
    });
  });

  it('returns zero for free calls', () => {
    expect(estimateApiCallCost({ pricePerCallMicros: '0' })).toEqual(ZERO);
  });

  it('guards non-integer/negative/garbage micros to zero', () => {
    expect(estimateApiCallCost({ pricePerCallMicros: 'abc' })).toEqual(ZERO);
    expect(estimateApiCallCost({ pricePerCallMicros: '-1' })).toEqual(ZERO);
    expect(estimateApiCallCost({ pricePerCallMicros: '1.5' })).toEqual(ZERO);
  });
});
