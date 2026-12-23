import type { Redis } from 'ioredis';
import { PartitionArchivalProbe, PartitionsOverdueProbe } from './partitionArchival.probe.js';

const probe = (get: () => Promise<string | null>) => new PartitionArchivalProbe({ get } as unknown as Redis).probe();
const result = (daysAgo: number, overdue: string[]) => () => Promise.resolve(JSON.stringify({ at: new Date(Date.now() - daysAgo * 86_400_000).toISOString(), overdue }));

describe('PartitionArchivalProbe (svc-945-01)', () => {
  // One customer's locked bucket is overdue for years, and must not hide that nothing runs (svc-950-05).
  it('is up when the archiving runs, whatever it had to leave', async () => {
    await expect(probe(result(1, []))).resolves.toEqual({ status: 'up' });
    await expect(probe(result(1, ['run_artifacts_y2026m01']))).resolves.toEqual({ status: 'up' });
  });

  it('has another beside it that names the partitions that are overdue', async () => {
    const overdue = (get: () => Promise<string | null>) => new PartitionsOverdueProbe({ get } as unknown as Redis).probe();
    await expect(overdue(result(1, []))).resolves.toEqual({ status: 'up' });
    await expect(overdue(result(1, ['run_artifacts_y2026m01']))).resolves.toMatchObject({ status: 'down', errorSummary: '1 overdue: run_artifacts_y2026m01' });
    await expect(overdue(() => Promise.resolve(null))).resolves.toEqual({ status: 'unknown' });
  });

  it('is down when the archiving no longer runs', async () => {
    await expect(probe(result(4, []))).resolves.toMatchObject({ status: 'down' });
  });

  it('does not know before the first run, nor without Redis', async () => {
    await expect(probe(() => Promise.resolve(null))).resolves.toEqual({ status: 'unknown' });
    await expect(probe(() => Promise.reject(new Error('Command timed out')))).resolves.toEqual({ status: 'unknown' });
  });
});
