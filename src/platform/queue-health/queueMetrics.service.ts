// svc/src/platform/queue-health/queueMetrics.service.ts
import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { QueueDepthProbe } from './probes/queueDepth.probe.js';

export interface QueueMetric {
  queue: string;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
}

/** The runs of each tier, counted in the database, and the jobs of the one queue of BullMQ that is watched, too. */
@Injectable()
export class QueueMetricsService {
  constructor(
    private readonly runs: QueueDepthProbe,
    @InjectQueue('usage-retry') private readonly usageRetryQ: Queue,
  ) {}

  async getMetrics(): Promise<QueueMetric[]> {
    const [runs, usage] = await Promise.all([this.runs.counts(), this.usageRetryQ.getJobCounts('wait', 'active', 'delayed', 'failed')]);
    return [
      ...runs.map(({ name, wait, active, delayed, failed }) => ({ queue: name, waiting: wait, active, delayed, failed })),
      { queue: 'usage-retry', waiting: Number(usage.wait ?? 0), active: Number(usage.active ?? 0), delayed: Number(usage.delayed ?? 0), failed: Number(usage.failed ?? 0) },
    ];
  }
}
