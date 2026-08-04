import { BOOTSTRAP_PRICING } from './pricing-table.js';

describe('BOOTSTRAP_PRICING', () => {
  it('contains the current Anthropic lineup with cache pricing', () => {
    expect(BOOTSTRAP_PRICING['claude-opus-4-8']).toEqual({
      inputPerMtok: 5.0,
      outputPerMtok: 25.0,
      cacheCreationPerMtok: 6.25,
      cacheReadPerMtok: 0.5,
    });
    expect(BOOTSTRAP_PRICING['claude-sonnet-5']).toEqual({
      inputPerMtok: 3.0,
      outputPerMtok: 15.0,
      cacheCreationPerMtok: 3.75,
      cacheReadPerMtok: 0.3,
    });
    expect(BOOTSTRAP_PRICING['claude-haiku-4-5']).toEqual({
      inputPerMtok: 1.0,
      outputPerMtok: 5.0,
      cacheCreationPerMtok: 1.25,
      cacheReadPerMtok: 0.1,
    });
    expect(BOOTSTRAP_PRICING['claude-fable-5']).toEqual({
      inputPerMtok: 10.0,
      outputPerMtok: 50.0,
      cacheCreationPerMtok: 12.5,
      cacheReadPerMtok: 1.0,
    });
  });

  // claude-sonnet-4-6 is superseded by claude-sonnet-5 but still active in
  // token-svc's catalog — org configs saved before the lineup refresh can
  // still reference it (Assist zero-cost metering-miss finding, 2026-08-04).
  it('contains the superseded-but-still-priced claude-sonnet-4-6 at the same rate as claude-sonnet-5', () => {
    expect(BOOTSTRAP_PRICING['claude-sonnet-4-6']).toEqual({
      inputPerMtok: 3.0,
      outputPerMtok: 15.0,
      cacheCreationPerMtok: 3.75,
      cacheReadPerMtok: 0.3,
    });
  });

  it('contains the gpt-5 family with cache-read pricing only (no cache-creation)', () => {
    expect(BOOTSTRAP_PRICING['gpt-5']).toEqual({ inputPerMtok: 1.25, outputPerMtok: 10.0, cacheReadPerMtok: 0.13 });
    expect(BOOTSTRAP_PRICING['gpt-5-mini']).toEqual({ inputPerMtok: 0.25, outputPerMtok: 2.0, cacheReadPerMtok: 0.03 });
    expect(BOOTSTRAP_PRICING['gpt-5-nano']).toEqual({ inputPerMtok: 0.05, outputPerMtok: 0.4, cacheReadPerMtok: 0.01 });
  });

  it('contains gpt-4.1, gpt-4o, and reasoning families with cache-read pricing', () => {
    expect(BOOTSTRAP_PRICING['gpt-4.1']).toEqual({ inputPerMtok: 2.0, outputPerMtok: 8.0, cacheReadPerMtok: 0.5 });
    expect(BOOTSTRAP_PRICING['gpt-4.1-mini']).toEqual({ inputPerMtok: 0.4, outputPerMtok: 1.6, cacheReadPerMtok: 0.1 });
    expect(BOOTSTRAP_PRICING['gpt-4o']).toEqual({ inputPerMtok: 2.5, outputPerMtok: 10.0, cacheReadPerMtok: 1.25 });
    expect(BOOTSTRAP_PRICING['gpt-4o-mini']).toEqual({ inputPerMtok: 0.15, outputPerMtok: 0.6, cacheReadPerMtok: 0.08 });
    expect(BOOTSTRAP_PRICING['o3']).toEqual({ inputPerMtok: 2.0, outputPerMtok: 8.0, cacheReadPerMtok: 0.5 });
    expect(BOOTSTRAP_PRICING['o4-mini']).toEqual({ inputPerMtok: 1.1, outputPerMtok: 4.4, cacheReadPerMtok: 0.28 });
  });

  it('cache pricing fields are optional — OpenAI rows have no cache-creation field', () => {
    for (const slug of ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o3', 'o4-mini']) {
      expect(BOOTSTRAP_PRICING[slug].cacheCreationPerMtok).toBeUndefined();
    }
  });

  it('returns undefined for unknown models (no throw)', () => {
    expect(BOOTSTRAP_PRICING['claude-foo']).toBeUndefined();
  });

  it('has 14 model rows total (5 Anthropic incl. superseded sonnet-4-6 + 9 dormant OpenAI)', () => {
    expect(Object.keys(BOOTSTRAP_PRICING)).toHaveLength(14);
  });
});
