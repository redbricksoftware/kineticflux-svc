import { requireRatioEnv } from './requireRatioEnv.js';

describe('requireRatioEnv (fail-closed bounded-float env parsing)', () => {
  it('returns the fallback when the value is unset (deliberate default, not a typo)', () => {
    expect(requireRatioEnv('WORKER_RETRY_JITTER_RATIO', undefined, 0.25)).toBe(0.25);
  });

  it('returns a clean in-range ratio', () => {
    expect(requireRatioEnv('X', '0.25', 0.25)).toBe(0.25);
    expect(requireRatioEnv('X', '0', 0.25)).toBe(0); // min is inclusive — 0 = no jitter
    expect(requireRatioEnv('X', '0.999', 0.25)).toBe(0.999);
  });

  it('throws on a non-numeric value ("bad" → NaN)', () => {
    expect(() => requireRatioEnv('WORKER_RETRY_JITTER_RATIO', 'bad', 0.25)).toThrow(/WORKER_RETRY_JITTER_RATIO/);
  });

  it('rejects a garbage tail (Number, not parseFloat — "0.25x" must NOT parse to 0.25)', () => {
    expect(() => requireRatioEnv('X', '0.25x', 0.25)).toThrow(/expected a finite number/);
  });

  it('throws on an empty string (Number("") === 0, but blank is malformed not "0")', () => {
    expect(() => requireRatioEnv('X', '', 0.25)).toThrow(/expected a finite number/);
  });

  it('throws on a blank/whitespace string', () => {
    expect(() => requireRatioEnv('X', '   ', 0.25)).toThrow();
  });

  it('throws on a value at or above the exclusive max (1.0 is out of range)', () => {
    expect(() => requireRatioEnv('X', '1', 0.25)).toThrow();
    expect(() => requireRatioEnv('X', '1.5', 0.25)).toThrow();
  });

  it('throws on a negative value (below the inclusive min of 0)', () => {
    expect(() => requireRatioEnv('X', '-0.1', 0.25)).toThrow();
  });

  it('throws on Infinity', () => {
    expect(() => requireRatioEnv('X', 'Infinity', 0.25)).toThrow();
  });

  it('honors custom min/max bounds', () => {
    expect(requireRatioEnv('X', '5', 1, 1, 10)).toBe(5);
    expect(() => requireRatioEnv('X', '10', 1, 1, 10)).toThrow(); // max exclusive
    expect(() => requireRatioEnv('X', '0.5', 1, 1, 10)).toThrow(); // below min
  });
});
