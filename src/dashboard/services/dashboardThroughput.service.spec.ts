import { FlowRun, TimeRangeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { DashboardThroughputService } from './dashboardThroughput.service.js';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const NOW = new Date('2026-05-09T12:00:00.000Z');

describe('DashboardThroughputService', () => {
  it('scopes by org and passes the bucket interval to date_bin', async () => {
    const query = jest.fn() as jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
    query.mockResolvedValue([]);
    const repo = { query };
    const svc = new DashboardThroughputService(repo as unknown as Repository<FlowRun>);
    await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);

    const [sql, params] = repo.query.mock.calls[0];
    expect(sql).toContain('date_bin($4::interval');
    expect(sql).toContain('"organizationId" = $1');
    expect(params[0]).toBe(ORG);
    expect(params[3]).toBe('1 hour');
  });

  it('zero-fills every bucket in the window via generate_series', async () => {
    const query = jest.fn() as jest.Mock<Promise<unknown[]>, [string, unknown[]]>;
    query.mockResolvedValue([]);
    const repo = { query };
    const svc = new DashboardThroughputService(repo as unknown as Repository<FlowRun>);
    await svc.get(ORG, TimeRangeENUM.LAST_30D, NOW);

    const [sql] = repo.query.mock.calls[0];
    expect(sql).toContain('generate_series');
    expect(sql).toContain('LEFT JOIN');
    expect(sql).toContain('"flow_runs"');
  });

  it('maps rows to ThroughputBucketDTO with ISO timestamps and numeric counts', async () => {
    const repo = {
      query: jest.fn().mockResolvedValue([
        { bucket_start: new Date('2026-05-09T11:00:00.000Z'), success_count: '7', error_count: '1' },
        { bucket_start: new Date('2026-05-09T12:00:00.000Z'), success_count: '0', error_count: '0' },
      ]),
    };
    const svc = new DashboardThroughputService(repo as unknown as Repository<FlowRun>);
    const out = await svc.get(ORG, TimeRangeENUM.LAST_1H, NOW);

    expect(out.bucketSizeSeconds).toBe(300);
    expect(out.buckets).toHaveLength(2);
    expect(out.buckets[0]).toEqual({
      bucketStart: '2026-05-09T11:00:00.000Z',
      successCount: 7,
      errorCount: 1,
    });
  });

  it('returns empty buckets array when no runs', async () => {
    const repo = { query: jest.fn().mockResolvedValue([]) };
    const svc = new DashboardThroughputService(repo as unknown as Repository<FlowRun>);
    const out = await svc.get(ORG, TimeRangeENUM.LAST_24H, NOW);
    expect(out.buckets).toEqual([]);
    expect(out.bucketSizeSeconds).toBe(3600);
  });
});
