import { DataSource } from 'typeorm';
import { PostgresReplicaProbe } from './postgresReplica.probe.js';

describe('PostgresReplicaProbe', () => {
  it('returns up on SELECT 1 success', async () => {
    const ds = { query: jest.fn().mockResolvedValue([{ '?column?': 1 }]) } as unknown as DataSource;
    const p = new PostgresReplicaProbe(ds);
    await expect(p.probe()).resolves.toEqual({ status: 'up' });
  });

  it('returns down with truncated errorSummary on failure', async () => {
    const ds = { query: jest.fn().mockRejectedValue(new Error('x'.repeat(250))) } as unknown as DataSource;
    const p = new PostgresReplicaProbe(ds);
    const r = await p.probe();
    expect(r.status).toBe('down');
    expect(r.errorSummary?.length).toBe(200);
  });
});
