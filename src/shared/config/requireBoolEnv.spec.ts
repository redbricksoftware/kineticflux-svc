import { requireBoolEnv } from './requireBoolEnv.js';

describe('requireBoolEnv', () => {
  it.each([undefined, '', '  '])('takes the fallback for %p', (raw) => {
    expect(requireBoolEnv('X', raw, false)).toBe(false);
    expect(requireBoolEnv('X', raw, true)).toBe(true);
  });

  it.each([
    ['true', true],
    [' TRUE ', true],
    ['false', false],
    ['False', false],
  ])('reads %p as %p', (raw, expected) => {
    expect(requireBoolEnv('X', raw, !expected)).toBe(expected);
  });

  it.each(['1', '0', 'yes', 'ture'])('refuses %p, naming the variable', (raw) => {
    expect(() => requireBoolEnv('ALLOW_X', raw, false)).toThrow(`Invalid ALLOW_X="${raw}"`);
  });
});
