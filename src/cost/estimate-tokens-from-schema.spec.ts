import { estimateTokensFromSchema } from './estimate-tokens-from-schema';

describe('estimateTokensFromSchema', () => {
  it('returns the heuristic for an empty schema', () => {
    expect(estimateTokensFromSchema({})).toBeGreaterThan(0);
  });

  it('scales with the number of object properties', () => {
    const small = { type: 'object', properties: { a: { type: 'string' } } };
    const large = {
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'string' },
        c: { type: 'string' },
        d: { type: 'string' },
      },
    };
    expect(estimateTokensFromSchema(large)).toBeGreaterThan(estimateTokensFromSchema(small));
  });

  it('respects array maxItems when present', () => {
    const small = { type: 'array', items: { type: 'string' }, maxItems: 1 };
    const large = { type: 'array', items: { type: 'string' }, maxItems: 100 };
    expect(estimateTokensFromSchema(large)).toBeGreaterThan(estimateTokensFromSchema(small));
  });

  it('handles nested objects', () => {
    const flat = { type: 'object', properties: { a: { type: 'string' } } };
    const nested = {
      type: 'object',
      properties: {
        a: { type: 'object', properties: { b: { type: 'string' }, c: { type: 'string' } } },
      },
    };
    expect(estimateTokensFromSchema(nested)).toBeGreaterThanOrEqual(estimateTokensFromSchema(flat));
  });

  it('returns a positive number for null/undefined input', () => {
    expect(estimateTokensFromSchema(null as any)).toBeGreaterThan(0);
    expect(estimateTokensFromSchema(undefined as any)).toBeGreaterThan(0);
  });
});
