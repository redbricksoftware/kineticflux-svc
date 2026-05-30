import { QueueDepthProbe } from './queueDepth.probe.js';
import type { Queue } from 'bullmq';

function makeFakeQueue(opts: { counts: Record<string, number>; completed: Array<{ id: string; processedOn: number }> }): Queue {
  return {
    getJobCounts: jest.fn().mockResolvedValue(opts.counts),
    getJobs: jest.fn().mockResolvedValue(opts.completed),
  } as unknown as Queue;
}

describe('QueueDepthProbe', () => {
  const now = Date.UTC(2026, 4, 23, 12, 0, 0);
  beforeAll(() => jest.useFakeTimers().setSystemTime(now));
  afterAll(() => jest.useRealTimers());

  it('maps BullMQ counts onto the QueueDepthDTO shape', async () => {
    const q = makeFakeQueue({
      counts: { wait: 42, active: 8, delayed: 0, failed: 3, completed: 999 },
      completed: [
        { id: '1', processedOn: now - 1000 },
        { id: '2', processedOn: now - 1000 * 60 * 30 },
      ],
    });

    const probe = new QueueDepthProbe(500);
    const row = await probe.probe('runs-default', q);

    expect(row).toEqual({
      name: 'runs-default',
      wait: 42,
      active: 8,
      delayed: 0,
      failed: 3,
      completedLastHour: 2,
      completedLastHourCappedAt500: false,
    });
  });

  it('caps completedLastHour at the configured ceiling when all returned jobs fall inside the window', async () => {
    const completed = Array.from({ length: 500 }, (_, i) => ({ id: String(i), processedOn: now - 10_000 }));
    const q = makeFakeQueue({ counts: { wait: 0, active: 0, delayed: 0, failed: 0, completed: 600 }, completed });
    const probe = new QueueDepthProbe(500);
    const row = await probe.probe('runs-high', q);

    expect(row.completedLastHour).toBe(500);
    expect(row.completedLastHourCappedAt500).toBe(true);
  });

  it('does NOT mark capped when fewer than ceiling jobs come back', async () => {
    const completed = Array.from({ length: 250 }, (_, i) => ({ id: String(i), processedOn: now - 10_000 }));
    const q = makeFakeQueue({ counts: { wait: 0, active: 0, delayed: 0, failed: 0, completed: 250 }, completed });
    const probe = new QueueDepthProbe(500);
    const row = await probe.probe('runs-low', q);

    expect(row.completedLastHour).toBe(250);
    expect(row.completedLastHourCappedAt500).toBe(false);
  });
});
