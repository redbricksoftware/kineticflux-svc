import { substituteArtifactPlaceholders } from './substitute-artifact-placeholders.js';

describe('substituteArtifactPlaceholders (svc-local, 61-F1)', () => {
  const PH1 = '019e4c58-96b3-7104-baf5-ce998faaa507';
  const REAL1 = '6f2c7e1a-7b1d-4e1d-9f2e-2a8b1c4d6e10';
  const PH2 = '11111111-2222-3333-4444-555555555555';
  const REAL2 = '99999999-8888-7777-6666-555555555555';

  it('swaps a top-level placeholder string', () => {
    const map = new Map([[PH1, REAL1]]);
    expect(substituteArtifactPlaceholders(PH1, map)).toBe(REAL1);
  });

  it('recurses into nested objects and arrays', () => {
    const map = new Map([
      [PH1, REAL1],
      [PH2, REAL2],
    ]);
    const input = {
      vA: { outputs: { artifactId: PH1, nested: [{ id: PH2 }, 'plain'] } },
      vB: { value: 42, flag: true, missing: null },
    };
    expect(substituteArtifactPlaceholders(input, map)).toEqual({
      vA: { outputs: { artifactId: REAL1, nested: [{ id: REAL2 }, 'plain'] } },
      vB: { value: 42, flag: true, missing: null },
    });
  });

  it('leaves unrelated strings and non-string scalars untouched', () => {
    const map = new Map([[PH1, REAL1]]);
    expect(substituteArtifactPlaceholders('hello', map)).toBe('hello');
    expect(substituteArtifactPlaceholders(7, map)).toBe(7);
    expect(substituteArtifactPlaceholders(false, map)).toBe(false);
    expect(substituteArtifactPlaceholders(null, map)).toBe(null);
  });

  it('is an idempotent no-op when the placeholder is absent', () => {
    const map = new Map([[PH1, REAL1]]);
    const input = { v: { id: 'some-other-string' }, list: [1, 2, 3] };
    const out = substituteArtifactPlaceholders(input, map);
    expect(out).toEqual(input);
    // Re-running over the already-substituted result changes nothing.
    expect(substituteArtifactPlaceholders(out, map)).toEqual(input);
  });

  it('does not mutate the input structure', () => {
    const map = new Map([[PH1, REAL1]]);
    const input = { id: PH1 };
    const out = substituteArtifactPlaceholders(input, map);
    expect(input).toEqual({ id: PH1 });
    expect(out).toEqual({ id: REAL1 });
    expect(out).not.toBe(input);
  });
});
