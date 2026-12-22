// svc/src/platform/queue-health/services/queueHealthSnapshot.service.ts
import { Inject, Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { RUN_QUEUE_NAMES } from '@kineticflux/shared-dto';
import type { QueueHealthSnapshotDTO, QueueDepthDTO, WorkerRowDTO, RecentFailureRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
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

/**
 * Envelope returned by build(): the (possibly-degraded) snapshot plus a
 * per-section flag saying which probes fell back to their empty shape. The
 * poller consumes `degraded.workers` to avoid emitting phantom worker
 * transitions from an empty read (SVC-BUG-229); the controller ignores it and
 * just returns `snapshot` (the existing DTO with empty sections renders fine).
 */
export interface QueueHealthBuildResult {
  snapshot: QueueHealthSnapshotDTO;
  degraded: { queues: boolean; workers: boolean; recentFailures: boolean };
}

@Injectable()
export class QueueHealthSnapshotService {
  constructor(
    private readonly queueDepth: QueueDepthProbe,
    private readonly liveWorkers: LiveWorkersProbe,
    private readonly wedgedWorkers: WedgedWorkersProbe,
    private readonly recentFailures: RecentFailuresProbe,
    @Inject(QUEUE_MAP_TOKEN) private readonly queueMap: Record<QueueDepthDTO['name'], Queue>,
  ) {}

  async build(): Promise<QueueHealthBuildResult> {
    const degraded = { queues: false, workers: false, recentFailures: false };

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
      this.guard(
        Promise.all(QUEUE_NAMES.map((name) => this.queueDepth.probe(name, this.queueMap[name]))),
        () => this.emptyQueues(),
        () => (degraded.queues = true),
      ),
      this.guard(
        this.liveWorkers.probe(),
        () => [] as WorkerRowDTO[],
        () => (degraded.workers = true),
      ),
      this.guard(
        this.recentFailures.probe(),
        () => [] as RecentFailureRowDTO[],
        () => (degraded.recentFailures = true),
      ),
    ]);

    const wedged = this.wedgedWorkers.derive(workers);
    return {
      snapshot: {
        queues,
        workers,
        wedgedCount: wedged.wedgedCount,
        recentFailures: failures,
        generatedAt: new Date().toISOString(),
      },
      degraded,
    };
  }

  /** Race a probe against the bound; on timeout OR rejection, mark degraded and yield the empty shape. */
  private async guard<T>(p: Promise<T>, empty: () => T, mark: () => void): Promise<T> {
    return withTimeout(p, PROBE_TIMEOUT_MS, () => {
      mark();
      return empty();
    }).catch(() => {
      mark();
      return empty();
    });
  }

  private emptyQueues(): QueueDepthDTO[] {
    return QUEUE_NAMES.map((name) => ({ name, wait: 0, active: 0, delayed: 0, failed: 0, completedLastHour: 0, completedLastHourCappedAt500: false }));
  }
}
