import { CHARS_PER_TOKEN_BY_ENCODING, charsToTokens, countTokens, resolveEncoding } from './tokenizer.js';

describe('resolveEncoding', () => {
  it('returns o200k_base for every GPT model', () => {
    for (const id of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna']) expect(resolveEncoding(id)).toBe('o200k_base');
  });

  it('returns cl100k_base for Claude family (proxy)', () => {
    expect(resolveEncoding('claude-opus-5-6')).toBe('cl100k_base');
    expect(resolveEncoding('claude-sonnet-5-6')).toBe('cl100k_base');
    expect(resolveEncoding('claude-haiku-5-5')).toBe('cl100k_base');
  });

  it('returns cl100k_base for unknown models (default)', () => {
    expect(resolveEncoding('gemini-2-5-pro')).toBe('cl100k_base');
    expect(resolveEncoding('mystery-model')).toBe('cl100k_base');
  });
});

describe('countTokens', () => {
  it('returns 0 for empty string', () => {
    expect(countTokens('', 'gpt-6.2-sol')).toBe(0);
    expect(countTokens('', 'claude-opus-5-6')).toBe(0);
  });

  it('returns a positive integer for non-empty text via o200k_base', () => {
    const n = countTokens('hello world', 'gpt-6.2-sol');
    expect(Number.isInteger(n)).toBe(true);
    expect(n).toBeGreaterThan(0);
    // "hello world" in o200k_base is 2 tokens; allow ±1 for any minor lib variance.
    expect(n).toBeLessThanOrEqual(3);
  });

  it('returns a positive integer for non-empty text via cl100k_base (Claude proxy)', () => {
    const n = countTokens('hello world', 'claude-sonnet-5-6');
    expect(Number.isInteger(n)).toBe(true);
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThanOrEqual(3);
  });

  it('encoder cache: repeated calls return identical counts (no re-init artifact)', () => {
    const a = countTokens('the quick brown fox', 'gpt-6.2-sol');
    const b = countTokens('the quick brown fox', 'gpt-6.2-sol');
    const c = countTokens('the quick brown fox', 'gpt-6.2-sol');
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('different encodings can produce different counts on the same text', () => {
    // English text: cl100k and o200k tokenize similarly but not always identically.
    // We just assert both counts are positive integers, not that they differ.
    const text = 'The quick brown fox jumps over the lazy dog. '.repeat(20);
    const cl = countTokens(text, 'claude-sonnet-5-6');
    const o2 = countTokens(text, 'gpt-6.2-sol');
    expect(cl).toBeGreaterThan(0);
    expect(o2).toBeGreaterThan(0);
  });
});

describe('charsToTokens', () => {
  it('returns 0 for non-positive char counts', () => {
    expect(charsToTokens(0, 'gpt-6.2-sol')).toBe(0);
    expect(charsToTokens(-100, 'gpt-6.2-sol')).toBe(0);
  });

  it('uses o200k_base ratio (3.7) for gpt-6.2-sol family', () => {
    expect(charsToTokens(370, 'gpt-6.2-sol')).toBeCloseTo(100, 6);
  });

  it('uses cl100k_base ratio (4.0) for Claude (proxy) and unknown models', () => {
    expect(charsToTokens(400, 'claude-opus-5-6')).toBeCloseTo(100, 6);
    expect(charsToTokens(400, 'gemini-2-5-pro')).toBeCloseTo(100, 6);
  });
});

describe('CHARS_PER_TOKEN_BY_ENCODING table', () => {
  it('exposes both encodings with the documented ratios', () => {
    expect(CHARS_PER_TOKEN_BY_ENCODING.o200k_base).toBe(3.7);
    expect(CHARS_PER_TOKEN_BY_ENCODING.cl100k_base).toBe(4.0);
  });
});
