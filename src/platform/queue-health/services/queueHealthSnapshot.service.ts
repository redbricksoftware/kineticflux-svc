// svc/src/platform/queue-health/services/queueHealthSnapshot.service.ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { RUN_QUEUE_NAMES } from '@kineticflux/shared-dto';
import type { QueueHealthSnapshotDTO, QueueHealthUnavailableDTO, QueueDepthDTO, WorkerRowDTO, RecentFailureRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { withTimeout } from '../../../shared/withTimeout.js';
import { QueueDepthProbe } from '../probes/queueDepth.probe.js';
import { LiveWorkersProbe } from '../probes/liveWorkers.probe.js';
import { WedgedWorkersProbe } from '../probes/wedgedWorkers.probe.js';
import { RecentFailuresProbe } from '../probes/recentFailures.probe.js';

export const QUEUE_NAMES: ReadonlyArray<QueueDepthDTO['name']> = RUN_QUEUE_NAMES;

export const QUEUE_MAP_TOKEN = Symbol('QUEUE_MAP');

// Per-probe bound. Each probe is raced independently so one wedged backing
// store (BullMQ / HEALTH_REDIS / Postgres) empties only its own section
// instead of hanging the whole snapshot (SVC-BUG-228).
const PROBE_TIMEOUT_MS = 3_000;

@Injectable()
export class QueueHealthSnapshotService {
  private readonly logger = new Logger(QueueHealthSnapshotService.name);
  /** Parts that could not be read the last time. */
  private readonly failing = new Set<keyof QueueHealthUnavailableDTO>();

  constructor(
    private readonly queueDepth: QueueDepthProbe,
    private readonly liveWorkers: LiveWorkersProbe,
    private readonly wedgedWorkers: WedgedWorkersProbe,
    private readonly recentFailures: RecentFailuresProbe,
    @Inject(QUEUE_MAP_TOKEN) private readonly queueMap: Record<QueueDepthDTO['name'], Queue>,
  ) {}

  async build(): Promise<QueueHealthSnapshotDTO> {
    const unavailable = { queues: false, workers: false, recentFailures: false };

    // Fan the three independent probes out concurrently (as before), but wrap
    // each in a per-probe timeout + reject-catch so a wedged backing store
    // degrades ONLY its own section. The BullMQ (queues) and Postgres
    // (recentFailures) probes ride SHARED clients we must not reconfigure, so
    // this per-call race is their only bound (R1/R3); the HEALTH_REDIS workers
    // probe also carries a client-level commandTimeout (R2), and this race
    // shapes that rejection into the degraded snapshot within a code-owned bound.
    // Pre-aborted-signal note: withTimeout is setTimeout-based (no AbortSignal),
    // so no synchronous abort check is needed at any of these sites.
    const [queues, workers, failures] = await Promise.all([
      this.guard('queues', unavailable, Promise.all(QUEUE_NAMES.map((name) => this.queueDepth.probe(name, this.queueMap[name]))), () => this.emptyQueues()),
      this.guard('workers', unavailable, this.liveWorkers.probe(), () => [] as WorkerRowDTO[]),
      this.guard('recentFailures', unavailable, this.recentFailures.probe(), () => [] as RecentFailureRowDTO[]),
    ]);

    const wedged = this.wedgedWorkers.derive(workers);
    return {
      queues,
      workers,
      wedgedCount: wedged.wedgedCount,
      recentFailures: failures,
      unavailable,
      generatedAt: new Date().toISOString(),
    };
  }

  /**
   * Race a probe against the bound; on timeout OR rejection, mark its part as unavailable and
   * yield the empty shape. The poller asks every few seconds, so an outage is logged when it
   * begins and when it ends. (svc-086-11)
   */
  private async guard<T>(part: keyof QueueHealthUnavailableDTO, unavailable: QueueHealthUnavailableDTO, p: Promise<T>, empty: () => T): Promise<T> {
    const failed = (reason: string): T => {
      unavailable[part] = true;
      if (!this.failing.has(part)) this.logger.warn(`queue health: ${part} cannot be read: ${reason}`);
      this.failing.add(part);
      return empty();
    };
    const result = await withTimeout(p, PROBE_TIMEOUT_MS, () => failed(`no answer within ${PROBE_TIMEOUT_MS} ms`)).catch((err: unknown) => failed(err instanceof Error ? err.message : String(err)));
    if (!unavailable[part] && this.failing.delete(part)) this.logger.log(`queue health: ${part} can be read again`);
    return result;
  }

  private emptyQueues(): QueueDepthDTO[] {
    return QUEUE_NAMES.map((name) => ({ name, wait: 0, active: 0, delayed: 0, failed: 0, completedLastHour: 0, completedLastHourCappedAt500: false }));
  }
}
