import { readFileSync } from 'node:fs';
import { getEncoding } from 'js-tiktoken';
import { CHARS_PER_TOKEN_BY_ENCODING, charsToTokens, countTokens, MAX_COUNTED_CHARS, resolveEncoding, TokenBudget } from './tokenizer.js';
import { slowness } from '../../test/helpers/cpuSeconds.js';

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

  describe.each([
    ['cl100k_base', 'claude-opus-5-6'],
    ['o200k_base', 'gpt-6.2-sol'],
  ] as const)('%s', (encoding, modelId) => {
    it('counts what js-tiktoken encodes, for ordinary text and for text made to merge', () => {
      const encoder = getEncoding(encoding);
      const texts = [
        'You are a helpful assistant. Answer in JSON: {"name": "…", "total": 12.50}\n\n\t- first\n\t- second  \n',
        'Größenänderung für Straßen, déjà vu, señor, Привет мир, こんにちは世界、東京都は日本の首都です。 안녕하세요 세계 مرحبا بالعالم 👩‍👩‍👧‍👦🇩🇪',
        readFileSync(new URL(import.meta.url), 'utf8'),
        'pneumonoultramicroscopicsilicovolcanoconiosis '.repeat(3),
        '\ud800 lone surrogate \u0000\u0001',
        ...['a', '-', ' ', '\n', '漢', '😀', 'ab', 'Aa', ' \t', '=-', 'é', 'ACGT'].map((s) => s.repeat(Math.ceil(600 / s.length))),
      ];
      // Deterministic noise of characters that share many merges.
      let seed = 7;
      const next = (n: number): number => (seed = (seed * 48271) % 2147483647) % n;
      for (const alphabet of ['etaoin', 'abcABC', '-=_*#/\\', ' \n\t', '的一是不了人我在有他', '😀😁é漢']) {
        const chars = [...alphabet];
        for (let i = 0; i < 40; i++) texts.push(Array.from({ length: 1 + next(120) }, () => chars[next(chars.length)]).join(''));
      }
      for (const text of texts) expect([text, countTokens(text, modelId)]).toEqual([text, encoder.encode(text, [], []).length]);
    });

    it('takes a special token for ordinary text instead of failing (svc-047-06)', () => {
      expect(countTokens('strip <|endoftext|> now', modelId)).toBe(getEncoding(encoding).encode('strip <|endoftext|> now', [], []).length);
    });

    it('does not block on a long run of one character (svc-047-01)', () => {
      countTokens('warm up', modelId);
      for (const char of ['a', '漢', '😀']) {
        const started = performance.now();
        // Took 5 to 60 s.
        expect(countTokens(char.repeat(10_000), modelId)).toBeGreaterThan(1_000);
        expect(performance.now() - started).toBeLessThan(1_000 * slowness());
      }
    });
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

describe('TokenBudget', () => {
  const MODEL = 'claude-opus-5-6';
  const sentence = 'The quick brown fox jumps over the lazy dog, and 12 more. ';

  it('counts exactly up to the limit, over all texts of an estimate', () => {
    const budget = new TokenBudget();
    const half = sentence.repeat(MAX_COUNTED_CHARS / 2 / sentence.length);
    expect(budget.countTokens(half, MODEL)).toBe(countTokens(half, MODEL));
    expect(budget.countTokens(half, MODEL)).toBe(countTokens(half, MODEL));
  });

  it('stays within 1 % of the exact number for a longer ordinary text', () => {
    const long = sentence.repeat(16_000);
    const exact = countTokens(long, MODEL);
    expect(Math.abs(new TokenBudget().countTokens(long, MODEL) - exact) / exact).toBeLessThan(0.01);
  });

  it('goes by the ratio of characters once nothing is left', () => {
    const budget = new TokenBudget();
    budget.countTokens('a '.repeat(MAX_COUNTED_CHARS / 2), MODEL);
    expect(budget.countTokens('漢'.repeat(400), MODEL)).toBe(100);
  });

  it('an estimate with the largest body that is accepted does not block the server (svc-047-01)', () => {
    countTokens('warm up', MODEL);
    const started = performance.now();
    new TokenBudget().countTokens('a'.repeat(1_000_000), MODEL);
    expect(performance.now() - started).toBeLessThan(1_500 * slowness());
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
