import { lookupPricing, PRICING } from './pricing-table';

describe('pricing-table', () => {
  it('lookupPricing returns the row for a known model', () => {
    expect(lookupPricing('claude-opus-4-7')).toEqual({ inputPerMtok: 5.0, outputPerMtok: 25.0 });
  });

  it('lookupPricing returns null for an unknown model', () => {
    expect(lookupPricing('claude-foo')).toBeNull();
  });

  it('preserves the three Anthropic models from the prior inline map', () => {
    expect(PRICING['claude-opus-4-7']).toEqual({ inputPerMtok: 5.0, outputPerMtok: 25.0 });
    expect(PRICING['claude-sonnet-4-6']).toEqual({ inputPerMtok: 3.0, outputPerMtok: 15.0 });
    expect(PRICING['claude-haiku-4-5']).toEqual({ inputPerMtok: 1.0, outputPerMtok: 5.0 });
  });
});
