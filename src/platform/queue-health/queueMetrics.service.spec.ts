// svc/src/platform/queue-health/queueMetrics.service.spec.ts
import { QueueMetricsService } from './queueMetrics.service.js';
import type { Queue } from 'bullmq';

interface MockQueue {
  queue: Queue;
  getJobCounts: jest.Mock;
}

function makeMockQueue(counts: Record<string, number>): MockQueue {
  const getJobCounts = jest.fn().mockResolvedValue(counts);
  return { queue: { getJobCounts } as unknown as Queue, getJobCounts };
}

describe('QueueMetricsService', () => {
  let service: QueueMetricsService;
  let defaultQ: MockQueue;
  let highQ: MockQueue;
  let lowQ: MockQueue;
  let usageRetryQ: MockQueue;

  beforeEach(() => {
    defaultQ = makeMockQueue({ wait: 5, active: 2, delayed: 1, failed: 0 });
    highQ = makeMockQueue({ wait: 10, active: 3, delayed: 0, failed: 1 });
    lowQ = makeMockQueue({ wait: 0, active: 0, delayed: 4, failed: 2 });
    usageRetryQ = makeMockQueue({ wait: 3, active: 0, delayed: 0, failed: 7 });

    service = new QueueMetricsService(defaultQ.queue, highQ.queue, lowQ.queue, usageRetryQ.queue);
  });

  it('returns metrics for all four queues', async () => {
    const result = await service.getMetrics();
    expect(result).toHaveLength(4);
    const names = result.map((r) => r.queue);
    expect(names).toEqual(['runs-default', 'runs-high', 'runs-low', 'usage-retry']);
  });

  it('maps wait → waiting and forwards counts correctly for runs-default', async () => {
    const result = await service.getMetrics();
    expect(result[0]).toEqual({
      queue: 'runs-default',
      waiting: 5,
      active: 2,
      delayed: 1,
      failed: 0,
    });
  });

  it('maps counts correctly for usage-retry', async () => {
    const result = await service.getMetrics();
    const usageRetryMetric = result.find((r) => r.queue === 'usage-retry');
    expect(usageRetryMetric).toEqual({
      queue: 'usage-retry',
      waiting: 3,
      active: 0,
      delayed: 0,
      failed: 7,
    });
  });

  it('calls getJobCounts with wait, active, delayed, failed on each queue', async () => {
    await service.getMetrics();
    for (const q of [defaultQ, highQ, lowQ, usageRetryQ]) {
      expect(q.getJobCounts).toHaveBeenCalledWith('wait', 'active', 'delayed', 'failed');
    }
  });

  it('treats missing count fields as 0', async () => {
    const sparseQ = { getJobCounts: jest.fn().mockResolvedValue({}) } as unknown as Queue;
    const sparseService = new QueueMetricsService(sparseQ, sparseQ, sparseQ, sparseQ);
    const result = await sparseService.getMetrics();
    expect(result[0]).toEqual({ queue: 'runs-default', waiting: 0, active: 0, delayed: 0, failed: 0 });
  });

  it('propagates errors from a failing queue', async () => {
    const failingQ = { getJobCounts: jest.fn().mockRejectedValue(new Error('Redis connection refused')) } as unknown as Queue;
    const errorService = new QueueMetricsService(failingQ, highQ.queue, lowQ.queue, usageRetryQ.queue);
    await expect(errorService.getMetrics()).rejects.toThrow('Redis connection refused');
  });
});
