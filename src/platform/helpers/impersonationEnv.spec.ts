import { parseImpersonationEnvInt } from './impersonationEnv.js';

describe('parseImpersonationEnvInt', () => {
  const KEY = 'IMPERSONATION_HARD_CAP_HOURS';
  const before = process.env[KEY];
  afterEach(() => {
    if (before === undefined) delete process.env[KEY];
    else process.env[KEY] = before;
  });
  const parse = (raw: string | undefined): number => {
    if (raw === undefined) delete process.env[KEY];
    else process.env[KEY] = raw;
    return parseImpersonationEnvInt(KEY, 4);
  };

  it('takes the default when the value is missing or blank', () => {
    expect([undefined, '', '  '].map(parse)).toEqual([4, 4, 4]);
    expect(parse('8')).toBe(8);
  });

  // With 0 or less every session of every admin has ended before it starts.
  it.each(['0', '-1', 'abc', 'Infinity'])('refuses %j', (raw) => {
    expect(() => parse(raw)).toThrow(KEY);
  });
});
