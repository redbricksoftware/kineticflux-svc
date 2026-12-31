import type { Queue } from 'bullmq';
import type { QueueCounts, QueueDepthProbe } from './probes/queueDepth.probe.js';
import { QueueMetricsService } from './queueMetrics.service.js';

const RUNS: QueueCounts[] = [
  { name: 'runs-default', wait: 5, active: 2, delayed: 1, failed: 0 },
  { name: 'runs-high', wait: 10, active: 3, delayed: 0, failed: 1 },
  { name: 'runs-low', wait: 0, active: 0, delayed: 4, failed: 2 },
];
const service = (counts: Promise<QueueCounts[]>, usageRetry: Promise<object>) => new QueueMetricsService({ counts: () => counts } as QueueDepthProbe, { getJobCounts: () => usageRetry } as unknown as Queue);

describe('QueueMetricsService', () => {
  it('returns the runs of each tier and the jobs of usage-retry', async () => {
    await expect(service(Promise.resolve(RUNS), Promise.resolve({ wait: 3, active: 0, delayed: 0, failed: 7 })).getMetrics()).resolves.toEqual([
      { queue: 'runs-default', waiting: 5, active: 2, delayed: 1, failed: 0 },
      { queue: 'runs-high', waiting: 10, active: 3, delayed: 0, failed: 1 },
      { queue: 'runs-low', waiting: 0, active: 0, delayed: 4, failed: 2 },
      { queue: 'usage-retry', waiting: 3, active: 0, delayed: 0, failed: 7 },
    ]);
  });

  it('treats missing count fields as 0', async () => {
    const result = await service(Promise.resolve(RUNS), Promise.resolve({})).getMetrics();
    expect(result[3]).toEqual({ queue: 'usage-retry', waiting: 0, active: 0, delayed: 0, failed: 0 });
  });

  it('propagates errors', async () => {
    await expect(service(Promise.resolve(RUNS), Promise.reject(new Error('Redis connection refused'))).getMetrics()).rejects.toThrow('Redis connection refused');
    await expect(service(Promise.reject(new Error('db away')), Promise.resolve({})).getMetrics()).rejects.toThrow('db away');
  });
});
