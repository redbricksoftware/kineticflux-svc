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
  it('returns pricePerCallUsd in all three positions', () => {
    expect(estimateApiCallCost({ pricePerCallUsd: 0.01 })).toEqual({
      lowUsd: '0.010000',
      expectedUsd: '0.010000',
      highUsd: '0.010000',
    });
  });

  it('returns zero for free calls', () => {
    expect(estimateApiCallCost({ pricePerCallUsd: 0 })).toEqual(ZERO);
  });

  it('guards NaN/negative pricePerCallUsd to zero', () => {
    expect(estimateApiCallCost({ pricePerCallUsd: NaN })).toEqual(ZERO);
    expect(estimateApiCallCost({ pricePerCallUsd: -1 })).toEqual(ZERO);
  });
});
