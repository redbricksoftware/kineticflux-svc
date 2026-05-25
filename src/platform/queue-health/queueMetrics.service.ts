// svc/src/platform/queue-health/queueMetrics.service.ts
import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

export interface QueueMetric {
  queue: string;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
}

@Injectable()
export class QueueMetricsService {
  constructor(
    @InjectQueue('runs-default') private readonly defaultQ: Queue,
    @InjectQueue('runs-high') private readonly highQ: Queue,
    @InjectQueue('runs-low') private readonly lowQ: Queue,
    @InjectQueue('usage-retry') private readonly usageRetryQ: Queue,
  ) {}

  async getMetrics(): Promise<QueueMetric[]> {
    const queues: Array<{ name: string; q: Queue }> = [
      { name: 'runs-default', q: this.defaultQ },
      { name: 'runs-high', q: this.highQ },
      { name: 'runs-low', q: this.lowQ },
      { name: 'usage-retry', q: this.usageRetryQ },
    ];
    return Promise.all(
      queues.map(async ({ name, q }) => {
        // BullMQ uses 'wait' internally; 'waiting' is aliased to 'wait' but the returned key is 'wait'.
        const counts = await q.getJobCounts('wait', 'active', 'delayed', 'failed');
        return {
          queue: name,
          waiting: Number(counts.wait ?? 0),
          active: Number(counts.active ?? 0),
          delayed: Number(counts.delayed ?? 0),
          failed: Number(counts.failed ?? 0),
        };
      }),
    );
  }
}
