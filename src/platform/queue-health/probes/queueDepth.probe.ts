import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { QueueDepthDTO } from '@kineticflux/shared-dto/dist/health/queueHealth.dto';

@Injectable()
export class QueueDepthProbe {
  constructor(private readonly completedScanCeiling: number) {}

  async probe(name: QueueDepthDTO['name'], queue: Queue): Promise<QueueDepthDTO> {
    const counts = await queue.getJobCounts('wait', 'active', 'delayed', 'failed');
    const completed = (await queue.getJobs(['completed'], 0, this.completedScanCeiling - 1, false)) as Array<{ processedOn?: number | null }>;

    const cutoff = Date.now() - 60 * 60 * 1000;
    const completedLastHour = completed.filter((j) => (j.processedOn ?? 0) >= cutoff).length;
    const completedLastHourCappedAt500 =
      completed.length >= this.completedScanCeiling && completedLastHour === completed.length;

    return {
      name,
      wait: Number(counts.wait ?? 0),
      active: Number(counts.active ?? 0),
      delayed: Number(counts.delayed ?? 0),
      failed: Number(counts.failed ?? 0),
      completedLastHour,
      completedLastHourCappedAt500,
    };
  }
}
