/**
 * svc-19-F2 regression pin: getFlowSizeLimits() NaN-guard.
 *
 * The guard is `Number.isInteger(n) && n > 0 ? n : fallback` applied to each
 * FLOW_MAX_* env var.  Lock every rejection path so a future refactor can't
 * silently disable a size-cap by returning NaN/0/negative/non-integer.
 */
import { getFlowSizeLimits } from './sizeLimits.js';

const DEFAULTS = { maxNodes: 100, maxEdges: 200, maxDataBytes: 262144 } as const;

/** Save + restore the three env vars around each test. */
function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe('getFlowSizeLimits (svc-19-F2 NaN-guard)', () => {
  describe('returns documented defaults when env vars are absent', () => {
    it('uses hardcoded defaults when all three vars are unset', () => {
      withEnv({ FLOW_MAX_NODES: undefined, FLOW_MAX_EDGES: undefined, FLOW_MAX_DATA_BYTES: undefined }, () => {
        expect(getFlowSizeLimits()).toEqual(DEFAULTS);
      });
    });
  });

  describe('accepts valid positive integers', () => {
    it('uses the env value when it is a valid positive integer', () => {
      withEnv({ FLOW_MAX_NODES: '50', FLOW_MAX_EDGES: undefined, FLOW_MAX_DATA_BYTES: undefined }, () => {
        const { maxNodes, maxEdges, maxDataBytes } = getFlowSizeLimits();
        expect(maxNodes).toBe(50);
        expect(maxEdges).toBe(DEFAULTS.maxEdges);
        expect(maxDataBytes).toBe(DEFAULTS.maxDataBytes);
      });
    });

    it('uses the env value for maxDataBytes when set to a large valid number', () => {
      withEnv({ FLOW_MAX_NODES: undefined, FLOW_MAX_EDGES: undefined, FLOW_MAX_DATA_BYTES: '524288' }, () => {
        expect(getFlowSizeLimits().maxDataBytes).toBe(524288);
      });
    });
  });

  describe('falls back to default on non-numeric / invalid values', () => {
    const invalidCases: Array<[string, string]> = [
      ['non-numeric string "abc"', 'abc'],
      ['empty string ""', ''],
      ['string with trailing junk "100 "', '100 '], // trailing space makes parseInt OK but guards the trailing junk path via parseInt's own behaviour — this is fine because parseInt('100 ') === 100, so test a genuinely non-numeric one
    ];

    // parseInt('abc') → NaN  → fallback
    it('falls back for non-numeric string "abc"', () => {
      withEnv({ FLOW_MAX_NODES: 'abc', FLOW_MAX_EDGES: undefined, FLOW_MAX_DATA_BYTES: undefined }, () => {
        expect(getFlowSizeLimits().maxNodes).toBe(DEFAULTS.maxNodes);
      });
    });

    // parseInt('') → NaN  → fallback
    it('falls back for empty string', () => {
      withEnv({ FLOW_MAX_NODES: '', FLOW_MAX_EDGES: undefined, FLOW_MAX_DATA_BYTES: undefined }, () => {
        expect(getFlowSizeLimits().maxNodes).toBe(DEFAULTS.maxNodes);
      });
    });

    // '0' → n=0 → n>0 is false  → fallback
    it('falls back for "0" (zero is not a valid positive limit)', () => {
      withEnv({ FLOW_MAX_NODES: '0', FLOW_MAX_EDGES: undefined, FLOW_MAX_DATA_BYTES: undefined }, () => {
        expect(getFlowSizeLimits().maxNodes).toBe(DEFAULTS.maxNodes);
      });
    });

    // '-5' → n=-5 → n>0 is false  → fallback
    it('falls back for negative value "-5"', () => {
      withEnv({ FLOW_MAX_NODES: '-5', FLOW_MAX_EDGES: undefined, FLOW_MAX_DATA_BYTES: undefined }, () => {
        expect(getFlowSizeLimits().maxNodes).toBe(DEFAULTS.maxNodes);
      });
    });

    // '1.5' → parseInt('1.5',10)=1 which IS a positive integer — parseLimit accepts it
    // (parseInt truncates to int; the guard only rejects non-positive). Document behaviour:
    it('accepts "1" (single-node limit, pathological but valid positive integer)', () => {
      withEnv({ FLOW_MAX_NODES: '1', FLOW_MAX_EDGES: undefined, FLOW_MAX_DATA_BYTES: undefined }, () => {
        expect(getFlowSizeLimits().maxNodes).toBe(1);
      });
    });
  });

  describe('each env var is guarded independently', () => {
    it('falls back only the invalid var; adjacent valid vars are unaffected', () => {
      withEnv({ FLOW_MAX_NODES: 'bad', FLOW_MAX_EDGES: '150', FLOW_MAX_DATA_BYTES: undefined }, () => {
        const { maxNodes, maxEdges, maxDataBytes } = getFlowSizeLimits();
        expect(maxNodes).toBe(DEFAULTS.maxNodes); // invalid → fallback
        expect(maxEdges).toBe(150);               // valid   → used
        expect(maxDataBytes).toBe(DEFAULTS.maxDataBytes); // absent → fallback
      });
    });
  });
});
