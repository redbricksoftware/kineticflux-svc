import { BOOTSTRAP_PRICING } from './pricing-table.js';

describe('BOOTSTRAP_PRICING', () => {
  it('holds the eight current models at the prices token-svc seeds', () => {
    // 0.13 is token-svc's 0.125 cache-write rate rounded to whole micro-cents.
    expect(BOOTSTRAP_PRICING).toEqual({
      'claude-fable-5-2': { inputPerMtok: 8, outputPerMtok: 40, cacheCreationPerMtok: 10, cacheReadPerMtok: 0.2 },
      'claude-opus-5-6': { inputPerMtok: 4, outputPerMtok: 20, cacheCreationPerMtok: 5, cacheReadPerMtok: 0.2 },
      'claude-sonnet-5-6': { inputPerMtok: 2, outputPerMtok: 10, cacheCreationPerMtok: 2.5, cacheReadPerMtok: 0.1 },
      'claude-haiku-5-5': { inputPerMtok: 0.1, outputPerMtok: 0.5, cacheCreationPerMtok: 0.13, cacheReadPerMtok: 0.01 },
      'gpt-6.3-astra': { inputPerMtok: 8, outputPerMtok: 40, cacheCreationPerMtok: 10, cacheReadPerMtok: 0.4 },
      'gpt-6.2-sol': { inputPerMtok: 2, outputPerMtok: 10, cacheCreationPerMtok: 2.5, cacheReadPerMtok: 0.1 },
      'gpt-6.1-terra': { inputPerMtok: 1, outputPerMtok: 5, cacheCreationPerMtok: 1.25, cacheReadPerMtok: 0.05 },
      'gpt-6-luna': { inputPerMtok: 0.1, outputPerMtok: 0.5, cacheCreationPerMtok: 0.13, cacheReadPerMtok: 0.01 },
    });
  });

  it('returns undefined for unknown model', () => {
    expect(BOOTSTRAP_PRICING['claude-foo']).toBeUndefined();
  });
});
