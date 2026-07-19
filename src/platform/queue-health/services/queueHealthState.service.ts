import { Injectable } from '@nestjs/common';
import type { QueueHealthSnapshotDTO, WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';

export interface WorkerTransitionDelta {
  online: WorkerRowDTO[];
  offline: string[];
}

/**
 * Process-local rolling state for the queue-health poller.
 *
 * SVC-BUG-229: this state (`latest` + `previousWorkerIds`) is INTENTIONALLY
 * process-local and is correct ONLY because the poller now holds a *sticky*
 * leader lock (acquireOrRenew) — one stable pod owns the rolling worker delta,
 * so the history is continuous and authoritative. It was NOT "multi-pod safe"
 * under the old release-every-tick model, where leadership bounced between pods
 * and each computed deltas against its own partial history (phantom transitions).
 */
@Injectable()
export class QueueHealthStateService {
  private latest: QueueHealthSnapshotDTO | null = null;
  private previousWorkerIds: Set<string> | null = null;

  getLatest(): QueueHealthSnapshotDTO | null {
    return this.latest;
  }

  /** Cache the latest snapshot for the cold-GET path. Always safe to call (even for a degraded snapshot). */
  setLatest(snapshot: QueueHealthSnapshotDTO): void {
    this.latest = snapshot;
  }

  /**
   * Compute the worker online/offline delta against the previous tick and roll
   * the baseline forward. Call this ONLY when the workers read was NOT degraded
   * — a degraded (empty) read must never touch `previousWorkerIds` or it would
   * look like "every worker went offline" (SVC-BUG-229). First call returns an
   * empty delta and just seeds the baseline (cold state).
   */
  applyWorkerDelta(workers: ReadonlyArray<WorkerRowDTO>): WorkerTransitionDelta {
    const currentIds = new Set(workers.map((w) => w.workerId));
    const delta: WorkerTransitionDelta = { online: [], offline: [] };
    if (this.previousWorkerIds !== null) {
      for (const w of workers) {
        if (!this.previousWorkerIds.has(w.workerId)) delta.online.push(w);
      }
      for (const prevId of this.previousWorkerIds) {
        if (!currentIds.has(prevId)) delta.offline.push(prevId);
      }
    }
    this.previousWorkerIds = currentIds;
    return delta;
  }
}
