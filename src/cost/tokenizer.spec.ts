import { CHARS_PER_TOKEN_BY_ENCODING, charsToTokens, countTokens, resolveEncoding } from './tokenizer.js';

describe('resolveEncoding', () => {
  it('returns o200k_base for gpt-5 family', () => {
    expect(resolveEncoding('gpt-5')).toBe('o200k_base');
    expect(resolveEncoding('gpt-5-mini')).toBe('o200k_base');
    expect(resolveEncoding('gpt-5-nano')).toBe('o200k_base');
  });

  it('returns o200k_base for gpt-4o family', () => {
    expect(resolveEncoding('gpt-4o')).toBe('o200k_base');
    expect(resolveEncoding('gpt-4o-mini')).toBe('o200k_base');
  });

  it('returns o200k_base for gpt-4.1 family', () => {
    expect(resolveEncoding('gpt-4.1')).toBe('o200k_base');
    expect(resolveEncoding('gpt-4.1-mini')).toBe('o200k_base');
  });

  it('returns o200k_base for o3 / o4-mini reasoning models', () => {
    expect(resolveEncoding('o3')).toBe('o200k_base');
    expect(resolveEncoding('o4-mini')).toBe('o200k_base');
  });

  it('returns cl100k_base for Claude family (proxy)', () => {
    expect(resolveEncoding('claude-opus-4-7')).toBe('cl100k_base');
    expect(resolveEncoding('claude-sonnet-4-6')).toBe('cl100k_base');
    expect(resolveEncoding('claude-haiku-4-5')).toBe('cl100k_base');
  });

  it('returns cl100k_base for unknown models (default)', () => {
    expect(resolveEncoding('gemini-2-5-pro')).toBe('cl100k_base');
    expect(resolveEncoding('mystery-model')).toBe('cl100k_base');
  });

  it('returns cl100k_base for legacy gpt-3.5 / non-4o gpt-4', () => {
    // gpt-3.5-turbo and plain gpt-4 use cl100k_base.
    expect(resolveEncoding('gpt-3.5-turbo')).toBe('cl100k_base');
    expect(resolveEncoding('gpt-4')).toBe('cl100k_base');
  });
});

describe('countTokens', () => {
  it('returns 0 for empty string', () => {
    expect(countTokens('', 'gpt-5')).toBe(0);
    expect(countTokens('', 'claude-opus-4-7')).toBe(0);
  });

  it('returns a positive integer for non-empty text via o200k_base', () => {
    const n = countTokens('hello world', 'gpt-5');
    expect(Number.isInteger(n)).toBe(true);
    expect(n).toBeGreaterThan(0);
    // "hello world" in o200k_base is 2 tokens; allow ±1 for any minor lib variance.
    expect(n).toBeLessThanOrEqual(3);
  });

  it('returns a positive integer for non-empty text via cl100k_base (Claude proxy)', () => {
    const n = countTokens('hello world', 'claude-sonnet-4-6');
    expect(Number.isInteger(n)).toBe(true);
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(3);
  });

  it('encoder cache: repeated calls return identical counts (no re-init artifact)', () => {
    const a = countTokens('the quick brown fox', 'gpt-5');
    const b = countTokens('the quick brown fox', 'gpt-5');
    const c = countTokens('the quick brown fox', 'gpt-5');
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('different encodings can produce different counts on the same text', () => {
    // English text: cl100k and o200k tokenize similarly but not always identically.
    // We just assert both counts are positive integers, not that they differ.
    const text = 'The quick brown fox jumps over the lazy dog. '.repeat(20);
    const cl = countTokens(text, 'claude-sonnet-4-6');
    const o2 = countTokens(text, 'gpt-5');
    expect(cl).toBeGreaterThan(0);
    expect(o2).toBeGreaterThan(0);
  });
});

describe('charsToTokens', () => {
  it('returns 0 for non-positive char counts', () => {
    expect(charsToTokens(0, 'gpt-5')).toBe(0);
    expect(charsToTokens(-100, 'gpt-5')).toBe(0);
  });

  it('uses o200k_base ratio (3.7) for gpt-5 family', () => {
    expect(charsToTokens(370, 'gpt-5')).toBeCloseTo(100, 6);
  });

  it('uses cl100k_base ratio (4.0) for Claude (proxy) and unknown models', () => {
    expect(charsToTokens(400, 'claude-opus-4-7')).toBeCloseTo(100, 6);
    expect(charsToTokens(400, 'gemini-2-5-pro')).toBeCloseTo(100, 6);
  });
});

describe('CHARS_PER_TOKEN_BY_ENCODING table', () => {
  it('exposes both encodings with the documented ratios', () => {
    expect(CHARS_PER_TOKEN_BY_ENCODING.o200k_base).toBe(3.7);
    expect(CHARS_PER_TOKEN_BY_ENCODING.cl100k_base).toBe(4.0);
  });
});
