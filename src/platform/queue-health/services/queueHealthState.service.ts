import { Injectable } from '@nestjs/common';
import type { QueueHealthSnapshotDTO, WorkerRowDTO } from '@kineticflux/shared-dto/dist/health/queueHealth.dto';

export interface WorkerTransitionDelta {
  online: WorkerRowDTO[];
  offline: string[];
}

@Injectable()
export class QueueHealthStateService {
  private latest: QueueHealthSnapshotDTO | null = null;
  private previousWorkerIds: Set<string> | null = null;

  getLatest(): QueueHealthSnapshotDTO | null {
    return this.latest;
  }

  applySnapshot(snapshot: QueueHealthSnapshotDTO): WorkerTransitionDelta {
    const currentIds = new Set(snapshot.workers.map((w) => w.workerId));
    const delta: WorkerTransitionDelta = { online: [], offline: [] };
    if (this.previousWorkerIds !== null) {
      for (const w of snapshot.workers) {
        if (!this.previousWorkerIds.has(w.workerId)) delta.online.push(w);
      }
      for (const prevId of this.previousWorkerIds) {
        if (!currentIds.has(prevId)) delta.offline.push(prevId);
      }
    }
    this.latest = snapshot;
    this.previousWorkerIds = currentIds;
    return delta;
  }
}
