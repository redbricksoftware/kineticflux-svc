import { DataSource } from 'typeorm';
import { PostgresReplicaProbe } from './postgresReplica.probe.js';
import { PROBE_QUERY_TIMEOUT_MS } from './pgProbeQueryTimeout.js';

function dsWithPool(poolQuery: jest.Mock): DataSource {
  return { driver: { master: { query: poolQuery } }, query: jest.fn() } as unknown as DataSource;
}

describe('PostgresReplicaProbe', () => {
  it('returns up on SELECT 1 success, routed through the pg.Pool with a client-side query_timeout', async () => {
    const poolQuery = jest.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] });
    const ds = dsWithPool(poolQuery);
    const p = new PostgresReplicaProbe(ds);
    await expect(p.probe()).resolves.toEqual({ status: 'up' });
    // SVC-PERF-056: query_timeout must be set so an abandoned probe doesn't
    // leak a checked-out connection under a blackhole-class DB failure.
    expect(poolQuery).toHaveBeenCalledWith(expect.objectContaining({ text: 'SELECT 1', query_timeout: PROBE_QUERY_TIMEOUT_MS }));
  });

  it('returns down with truncated errorSummary when the pooled query fails (e.g. query_timeout fires)', async () => {
    const poolQuery = jest.fn().mockRejectedValue(new Error('word '.repeat(50)));
    const ds = dsWithPool(poolQuery);
    const p = new PostgresReplicaProbe(ds);
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary?.length).toBe(200);
  });

  it('falls back to ds.query when the pg.Pool is not yet accessible (e.g. mid-boot)', async () => {
    const ds = { driver: {}, query: jest.fn().mockResolvedValue([{ '?column?': 1 }]) } as unknown as DataSource;
    const p = new PostgresReplicaProbe(ds);
    await expect(p.probe()).resolves.toEqual({ status: 'up' });
    expect((ds as unknown as { query: jest.Mock }).query).toHaveBeenCalledWith('SELECT 1');
  });
});
