import type { Repository } from 'typeorm';
import type { FlowRunVertexResult } from '@kineticflux/shared-dto';
import { VendorBreakdownProbe } from './vendorBreakdown.probe.js';

type RawRow = { vendor: string; status: string; error_code: string | null; error_type: string | null; n: string };
type RepoMock = { query: jest.Mock<Promise<unknown>, [string, ...unknown[]]> };

describe('VendorBreakdownProbe', () => {
  function makeRepo(rows: RawRow[]): RepoMock {
    return { query: jest.fn<Promise<unknown>, [string, ...unknown[]]>().mockResolvedValue(rows) };
  }
  function asRepo(repo: RepoMock): Repository<FlowRunVertexResult> {
    return repo as unknown as Repository<FlowRunVertexResult>;
  }

  it('folds rows into per-vendor buckets sorted by total DESC', async () => {
    const probe = new VendorBreakdownProbe(
      asRepo(
        makeRepo([
          { vendor: 'slack', status: 'BUILT', error_code: null, error_type: null, n: '8' },
          { vendor: 'slack', status: 'FAILED', error_code: 'RATE_LIMIT', error_type: 'ComponentExecutionError', n: '3' },
          { vendor: 'slack', status: 'FAILED_HANDLED', error_code: 'RATE_LIMIT', error_type: 'ComponentExecutionError', n: '1' },
          { vendor: 'stripe', status: 'BUILT', error_code: null, error_type: null, n: '5' },
          { vendor: 'stripe', status: 'FAILED', error_code: 'CARD_DECLINED', error_type: 'ComponentExecutionError', n: '1' },
          { vendor: 'stripe', status: 'TIMED_OUT', error_code: null, error_type: 'TimeoutError', n: '1' },
        ]),
      ),
    );
    const result = await probe.probe();

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      vendor: 'slack',
      total: 12,
      succeeded: 8,
      failed: 3,
      failedHandled: 1,
      timedOut: 0,
      errorRate: 4 / 12,
      topErrorCode: 'RATE_LIMIT',
    });
    expect(result[1].vendor).toBe('stripe');
    expect(result[1].total).toBe(7);
    expect(result[1].succeeded).toBe(5);
    expect(result[1].failed).toBe(1);
    expect(result[1].timedOut).toBe(1);
    // CARD_DECLINED < TimeoutError alphabetically → wins on 1-vs-1 tie
    expect(result[1].topErrorCode).toBe('CARD_DECLINED');
  });

  it('sorts ties by vendor ASC after total DESC', async () => {
    const probe = new VendorBreakdownProbe(
      asRepo(
        makeRepo([
          { vendor: 'zendesk', status: 'BUILT', error_code: null, error_type: null, n: '5' },
          { vendor: 'asana', status: 'BUILT', error_code: null, error_type: null, n: '5' },
        ]),
      ),
    );
    const result = await probe.probe();
    // both total=5 → vendor ASC: asana before zendesk
    expect(result.map((r) => r.vendor)).toEqual(['asana', 'zendesk']);
  });

  it('returns null topErrorCode when vendor has zero errors', async () => {
    const probe = new VendorBreakdownProbe(asRepo(makeRepo([{ vendor: 'slack', status: 'BUILT', error_code: null, error_type: null, n: '3' }])));
    const result = await probe.probe();
    expect(result[0].topErrorCode).toBeNull();
    expect(result[0].errorRate).toBe(0);
  });

  it('falls back to errorType when error.code is null', async () => {
    const probe = new VendorBreakdownProbe(
      asRepo(
        makeRepo([
          { vendor: 'stripe', status: 'TIMED_OUT', error_code: null, error_type: 'TimeoutError', n: '2' },
          { vendor: 'stripe', status: 'BUILT', error_code: null, error_type: null, n: '1' },
        ]),
      ),
    );
    const result = await probe.probe();
    expect(result[0].topErrorCode).toBe('TimeoutError');
  });

  it('sends the right SQL (24h window, no built-in component)', async () => {
    const repo = makeRepo([]);
    await new VendorBreakdownProbe(asRepo(repo)).probe();
    const sql = repo.query.mock.calls[0][0];
    expect(sql).toMatch(/vendor <> ALL\(\$1\)/);
    expect(repo.query.mock.calls[0][1]).toEqual([['core', 'kineticflux', 'generic']]);
    expect(sql).toMatch(/interval\s*'24 hours'/);
    expect(sql).toMatch(/GROUP BY/);
  });
});
