import { requirePosIntEnv } from './requirePosIntEnv.js';

describe('requirePosIntEnv (SVC-BUG-208 fail-closed env parsing)', () => {
  it('returns the fallback when the value is unset (deliberate default, not a typo)', () => {
    expect(requirePosIntEnv('X', undefined, 6)).toBe(6);
  });

  it('returns a clean positive integer', () => {
    expect(requirePosIntEnv('X', '6', 6)).toBe(6);
    expect(requirePosIntEnv('X', '12', 6)).toBe(12);
  });

  it('throws on a non-numeric value ("6 months" → NaN)', () => {
    expect(() => requirePosIntEnv('PARTITION_RETENTION_MONTHS', '6 months', 6)).toThrow(/PARTITION_RETENTION_MONTHS/);
  });

  it('throws on an empty string (Number("") === 0, below min)', () => {
    expect(() => requirePosIntEnv('X', '', 6)).toThrow(/expected an integer/);
  });

  it.each(['', ' ', '\t', 'none', '7 days'])('throws on %j also when 0 is allowed (svc-925-03)', (raw) => {
    expect(() => requirePosIntEnv('VAULT_OLD_DATA_KEEP_MS', raw, 6, 0)).toThrow(/VAULT_OLD_DATA_KEEP_MS/);
    expect(requirePosIntEnv('X', '0', 6, 0)).toBe(0);
  });

  it('throws on zero (below the default min of 1)', () => {
    expect(() => requirePosIntEnv('X', '0', 6)).toThrow();
  });

  it('throws on a negative value', () => {
    expect(() => requirePosIntEnv('X', '-1', 6)).toThrow();
  });

  it('throws on a fractional value (not an integer)', () => {
    expect(() => requirePosIntEnv('X', '6.5', 6)).toThrow();
  });

  it('honors a max, and says it', () => {
    expect(requirePosIntEnv('X', '9', 5, 1, 9)).toBe(9);
    expect(() => requirePosIntEnv('X', '10', 5, 1, 9)).toThrow(/>= 1 and <= 9/);
  });

  it('honors a custom min', () => {
    expect(requirePosIntEnv('X', '5', 10, 5)).toBe(5);
    expect(() => requirePosIntEnv('X', '4', 10, 5)).toThrow();
  });
});
