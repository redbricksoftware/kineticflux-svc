import { withStorableText } from './storableText.js';

describe('withStorableText', () => {
  it('replaces what jsonb refuses, in keys and values at any depth, and nothing else', () => {
    expect(withStorableText({ 'k\0': ['a\0b', { deep: '\uDE00\uD83D' }], ok: '\u{1F600} \n', n: 1, no: null, yes: true })).toEqual({
      'k\uFFFD': ['a\uFFFDb', { deep: '\uFFFD\uFFFD' }],
      ok: '\u{1F600} \n',
      n: 1,
      no: null,
      yes: true,
    });
  });
});
