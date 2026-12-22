import { computeDuplicateName } from './flowNaming.js';

describe('computeDuplicateName', () => {
  it('appends " (1)" when there is no trailing number', () => {
    expect(computeDuplicateName('ADP Chain integration test', new Set())).toBe('ADP Chain integration test (1)');
  });

  it('increments a trailing parenthesized number', () => {
    expect(computeDuplicateName('My Flow (2)', new Set())).toBe('My Flow (3)');
  });

  it('handles multi-digit trailing numbers', () => {
    expect(computeDuplicateName('My Flow (9)', new Set())).toBe('My Flow (10)');
  });

  it('treats non-numeric parentheses as part of the base name', () => {
    expect(computeDuplicateName('Foo (draft)', new Set())).toBe('Foo (draft) (1)');
  });

  it('skips names already taken (collision loop)', () => {
    const existing = new Set(['My Flow (1)', 'My Flow (2)']);
    expect(computeDuplicateName('My Flow', existing)).toBe('My Flow (3)');
  });

  it('skips taken names when the source already has a number', () => {
    const existing = new Set(['My Flow (3)']);
    expect(computeDuplicateName('My Flow (2)', existing)).toBe('My Flow (4)');
  });

  it('normalizes a missing space before the counter', () => {
    expect(computeDuplicateName('My Flow(2)', new Set())).toBe('My Flow (3)');
  });

  it('truncates the base so the result stays within 255 chars', () => {
    const base = 'x'.repeat(255);
    const result = computeDuplicateName(base, new Set());
    expect(result.length).toBeLessThanOrEqual(255);
    expect(result.endsWith(' (1)')).toBe(true);
  });

  // svc-059-01: from 2^53 on, adding 1 changes nothing, so the search never ended.
  it.each(['9007199254740992', '1234567890123456', '9'.repeat(240)])('treats a huge number as part of the name (%s)', (digits) => {
    const source = `X (${digits})`;
    // Fails instead of hanging if the search does not end.
    let asked = 0;
    const existing = { has: (name: string) => (++asked > 1000 ? false : name === source) } as unknown as ReadonlySet<string>;
    expect(computeDuplicateName(source, existing)).toBe(`${source} (1)`);
    expect(asked).toBeLessThan(10);
  });

  it('still counts from a number of six digits', () => {
    expect(computeDuplicateName('X (999999)', new Set(['X (999999)']))).toBe('X (1000000)');
    expect(computeDuplicateName('X (1000000)', new Set(['X (1000000)']))).toBe('X (1000000) (1)');
  });
});
