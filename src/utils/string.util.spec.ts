import { StringUtil } from './string.util';

describe('StringUtil', () => {
  describe('isUndefinedOrBlank', () => {
    it.each([
      [undefined, true],
      [null as unknown as undefined, true],
      ['', true],
      ['   ', true],
      ['a', false],
      ['  a  ', false],
    ])('isUndefinedOrBlank(%p) === %p', (input, expected) => {
      expect(StringUtil.isUndefinedOrBlank(input as string | undefined)).toBe(expected);
    });
  });

  describe('notUndefinedOrBlank', () => {
    it('returns true for numbers, booleans, dates, and non-blank strings', () => {
      expect(StringUtil.notUndefinedOrBlank(0)).toBe(true);
      expect(StringUtil.notUndefinedOrBlank(false)).toBe(true);
      expect(StringUtil.notUndefinedOrBlank(new Date())).toBe(true);
      expect(StringUtil.notUndefinedOrBlank('a')).toBe(true);
    });

    it('returns false for blank strings, undefined, null', () => {
      expect(StringUtil.notUndefinedOrBlank('')).toBe(false);
      expect(StringUtil.notUndefinedOrBlank('  ')).toBe(false);
      expect(StringUtil.notUndefinedOrBlank(undefined)).toBe(false);
      expect(StringUtil.notUndefinedOrBlank(null)).toBe(false);
    });
  });

  describe('escapeLikeWildcards', () => {
    it('escapes % and _', () => {
      expect(StringUtil.escapeLikeWildcards('a%b_c')).toBe('a\\%b\\_c');
    });
  });
});
