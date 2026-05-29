// svc/src/platform/queue-health/services/queueHealthSnapshot.service.ts
import { Inject, Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { QueueHealthSnapshotDTO, QueueDepthDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { QueueDepthProbe } from '../probes/queueDepth.probe.js';
import { LiveWorkersProbe } from '../probes/liveWorkers.probe.js';
import { WedgedWorkersProbe } from '../probes/wedgedWorkers.probe.js';
import { RecentFailuresProbe } from '../probes/recentFailures.probe.js';

export const QUEUE_NAMES: ReadonlyArray<QueueDepthDTO['name']> = ['runs-default', 'runs-high', 'runs-low'];

export const QUEUE_MAP_TOKEN = Symbol('QUEUE_MAP');

@Injectable()
export class QueueHealthSnapshotService {
  constructor(
    private readonly queueDepth: QueueDepthProbe,
    private readonly liveWorkers: LiveWorkersProbe,
    private readonly wedgedWorkers: WedgedWorkersProbe,
    private readonly recentFailures: RecentFailuresProbe,
    @Inject(QUEUE_MAP_TOKEN) private readonly queueMap: Record<QueueDepthDTO['name'], Queue>,
  ) {}

  async build(): Promise<QueueHealthSnapshotDTO> {
    const [queues, workers, failures] = await Promise.all([
      Promise.all(QUEUE_NAMES.map((name) => this.queueDepth.probe(name, this.queueMap[name]))),
      this.liveWorkers.probe(),
      this.recentFailures.probe(),
    ]);
    const wedged = this.wedgedWorkers.derive(workers);
    return {
      queues,
      workers,
      wedgedCount: wedged.wedgedCount,
      recentFailures: failures,
      generatedAt: new Date().toISOString(),
    };
  }
}
