// svc/src/platform/queue-health/queueMetrics.service.ts
import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { RUN_QUEUE_BY_TIER } from '@kineticflux/shared-dto';
import { QUEUE_NAMES } from './services/queueHealthSnapshot.service.js';

export interface QueueMetric {
  queue: string;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
}

/** Returns per-queue job counts for all four queues via direct BullMQ calls. */
@Injectable()
export class QueueMetricsService {
  constructor(
    @InjectQueue(RUN_QUEUE_BY_TIER.DEFAULT) private readonly defaultQ: Queue,
    @InjectQueue(RUN_QUEUE_BY_TIER.HIGH) private readonly highQ: Queue,
    @InjectQueue(RUN_QUEUE_BY_TIER.LOW) private readonly lowQ: Queue,
    @InjectQueue('usage-retry') private readonly usageRetryQ: Queue,
  ) {}

  async getMetrics(): Promise<QueueMetric[]> {
    const queues: Array<{ name: string; q: Queue }> = [
      { name: QUEUE_NAMES[0], q: this.defaultQ },
      { name: QUEUE_NAMES[1], q: this.highQ },
      { name: QUEUE_NAMES[2], q: this.lowQ },
      { name: 'usage-retry', q: this.usageRetryQ },
    ];

    return Promise.all(
      queues.map(async ({ name, q }) => {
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
