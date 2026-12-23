import type { Redis } from 'ioredis';
import { PartitionArchivalProbe } from './partitionArchival.probe.js';

const probe = (get: () => Promise<string | null>) => new PartitionArchivalProbe({ get } as unknown as Redis).probe();
const result = (daysAgo: number, overdue: string[]) => () => Promise.resolve(JSON.stringify({ at: new Date(Date.now() - daysAgo * 86_400_000).toISOString(), overdue }));

describe('PartitionArchivalProbe (svc-945-01)', () => {
  it('is up when nothing is overdue', async () => {
    await expect(probe(result(1, []))).resolves.toEqual({ status: 'up' });
  });

  it('is down and names the partitions that are overdue', async () => {
    await expect(probe(result(1, ['run_artifacts_y2026m01']))).resolves.toMatchObject({ status: 'down', errorSummary: '1 overdue: run_artifacts_y2026m01' });
  });

  it('is down when the archiving no longer runs', async () => {
    await expect(probe(result(4, []))).resolves.toMatchObject({ status: 'down' });
  });

  it('does not know before the first run, nor without Redis', async () => {
    await expect(probe(() => Promise.resolve(null))).resolves.toEqual({ status: 'unknown' });
    await expect(probe(() => Promise.reject(new Error('Command timed out')))).resolves.toEqual({ status: 'unknown' });
  });
});
