// svc/src/platform/cost-usage-rollup/helpers/mergeOrgRows.spec.ts
import { mergeOrgRows, type RunnerComputeRow } from './mergeOrgRows.js';

describe('mergeOrgRows', () => {
  it('merges left-only org row with zero compute', () => {
    const tokenRows = [{ orgId: 'a', spend24hCents: '100', spend7dCents: '500', eventCount24h: '2', eventCount7d: '5', lastEventAt: '2026-05-24T11:00:00.000Z' }];
    const computeRows: RunnerComputeRow[] = [];
    const out = mergeOrgRows(tokenRows, computeRows);
    expect(out).toEqual([
      expect.objectContaining({
        organizationId: 'a',
        spend24hCents: '100',
        spend7dCents: '500',
        eventCount7d: '5',
        computeMs24h: '0',
        computeMs7d: '0',
        lastEventAt: '2026-05-24T11:00:00.000Z',
      }),
    ]);
  });

  it('keeps how many events have an unknown cost, and says nothing for an older token-svc (D100)', () => {
    const row = { orgId: 'a', spend24hCents: '0', spend7dCents: '0', eventCount24h: '1', eventCount7d: '3', lastEventAt: 'X' };
    expect(mergeOrgRows([{ ...row, unknownCostEventCount24h: '1', unknownCostEventCount7d: '3' }], [])[0]).toMatchObject({ unknownCostEventCount24h: '1', unknownCostEventCount7d: '3' });
    expect(mergeOrgRows([row], [])[0]).not.toHaveProperty('unknownCostEventCount7d');
  });

  it('merges right-only org row with zero spend and null lastEventAt', () => {
    const out = mergeOrgRows([], [{ organizationId: 'b', computeMs24h: '1000', computeMs7d: '5000' }]);
    expect(out).toEqual([
      expect.objectContaining({
        organizationId: 'b',
        spend24hCents: '0',
        spend7dCents: '0',
        eventCount7d: '0',
        computeMs24h: '1000',
        computeMs7d: '5000',
        lastEventAt: null,
      }),
    ]);
  });

  it('merges intersecting rows from both sides', () => {
    const out = mergeOrgRows([{ orgId: 'a', spend24hCents: '100', spend7dCents: '500', eventCount24h: '2', eventCount7d: '5', lastEventAt: 'X' }], [{ organizationId: 'a', computeMs24h: '1000', computeMs7d: '5000' }]);
    expect(out).toHaveLength(1);
    expect(out[0].computeMs24h).toBe('1000');
    expect(out[0].spend24hCents).toBe('100');
  });

  it('sorts by BigInt(spend7dCents) DESC then orgId ASC', () => {
    const out = mergeOrgRows(
      [
        { orgId: 'a', spend24hCents: '0', spend7dCents: '50', eventCount24h: '0', eventCount7d: '1', lastEventAt: 'X' },
        { orgId: 'b', spend24hCents: '0', spend7dCents: '500', eventCount24h: '0', eventCount7d: '1', lastEventAt: 'X' },
        { orgId: 'c', spend24hCents: '0', spend7dCents: '50', eventCount24h: '0', eventCount7d: '1', lastEventAt: 'X' },
      ],
      [],
    );
    expect(out.map((r) => r.organizationId)).toEqual(['b', 'a', 'c']);
  });

  it('handles bigint values beyond Number.MAX_SAFE_INTEGER in the sort', () => {
    const big = '9007199254740993';
    const bigger = '9007199254740994';
    const out = mergeOrgRows(
      [
        { orgId: 'a', spend24hCents: '0', spend7dCents: big, eventCount24h: '0', eventCount7d: '1', lastEventAt: 'X' },
        { orgId: 'b', spend24hCents: '0', spend7dCents: bigger, eventCount24h: '0', eventCount7d: '1', lastEventAt: 'X' },
      ],
      [],
    );
    expect(out[0].organizationId).toBe('b');
  });
});
