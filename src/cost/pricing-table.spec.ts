import { BOOTSTRAP_PRICING } from './pricing-table';

describe('BOOTSTRAP_PRICING', () => {
  it('contains the three Anthropic rates verified 2026-05-04', () => {
    expect(BOOTSTRAP_PRICING['claude-opus-4-7']).toEqual({ inputPerMtok: 5.0, outputPerMtok: 25.0 });
    expect(BOOTSTRAP_PRICING['claude-sonnet-4-6']).toEqual({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    expect(BOOTSTRAP_PRICING['claude-haiku-4-5']).toEqual({ inputPerMtok: 1.0, outputPerMtok: 5.0 });
  });

  it('returns undefined for unknown models (no throw)', () => {
    expect(BOOTSTRAP_PRICING['claude-foo']).toBeUndefined();
  });
});
