import { topErrorReason } from './topErrorReason.js';

describe('topErrorReason', () => {
  it('picks the max-count code', () => {
    const counts = new Map<string, number>([
      ['RATE_LIMIT', 3],
      ['NOT_FOUND', 1],
    ]);
    expect(topErrorReason(counts)).toBe('RATE_LIMIT');
  });

  it('breaks ties by string ascending', () => {
    const counts = new Map<string, number>([
      ['SIGNATURE_INVALID', 2],
      ['NOT_FOUND', 2],
    ]);
    // NOT_FOUND < SIGNATURE_INVALID
    expect(topErrorReason(counts)).toBe('NOT_FOUND');
  });

  it('returns null for empty input', () => {
    expect(topErrorReason(new Map())).toBeNull();
  });

  it('handles a single entry', () => {
    expect(topErrorReason(new Map([['RATE_LIMIT', 1]]))).toBe('RATE_LIMIT');
  });

  it('handles three-way tie deterministically', () => {
    const counts = new Map<string, number>([
      ['CARD_DECLINED', 1],
      ['TimeoutError', 1],
      ['RATE_LIMIT', 1],
    ]);
    // alphabetic min wins on tie
    expect(topErrorReason(counts)).toBe('CARD_DECLINED');
  });
});
