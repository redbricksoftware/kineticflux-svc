import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { QueueHealthSnapshotDTO, WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { SHARED_REDIS_CLIENT } from '../../../shared/shared.constants.js';
import { QUEUE_HEALTH_SNAPSHOT_REDIS_KEY, QUEUE_HEALTH_SNAPSHOT_TTL_SECONDS } from '../queueHealth.constants.js';

export interface WorkerTransitionDelta {
  online: WorkerRowDTO[];
  offline: string[];
}

/**
 * Rolling state for the queue-health poller.
 *
 * Two halves with deliberately DIFFERENT scopes:
 *
 * - **`latest` — cluster-wide, in Redis.** It backs the cold-GET fallback on
 *   `GET /admin/platform/queue-health`, which any pod may serve. Held
 *   process-locally it was `null` forever on every non-leader pod, so the poll
 *   backstop for the (also process-local) SSE stream was itself pod-local — the
 *   surface had no working fallback at all at N≥2 (ADR 2026-08-02, §2.3 / P3).
 *
 * - **`previousWorkerIds` — process-local, and correct that way.** SVC-BUG-229:
 *   this is the baseline for a rolling worker delta and is authoritative ONLY
 *   because the poller holds a *sticky* leader lock (`acquireOrRenew`), so one
 *   stable pod owns a continuous history. It was NOT safe under the old
 *   release-every-tick model, where leadership bounced and each pod computed
 *   deltas against its own partial history (phantom transitions). Sharing it
 *   would recreate that hazard, not fix one: two pods reading and writing one
 *   baseline is exactly the interleaving the sticky lock exists to prevent.
 *   A leadership handover leaves the new leader cold, and `applyWorkerDelta`
 *   already emits nothing on a cold baseline.
 *
 * Both accessors degrade rather than throw: a Redis fault makes the snapshot
 * unavailable (the caller rebuilds), never wrong.
 */
@Injectable()
export class QueueHealthStateService {
  private readonly logger = new Logger(QueueHealthStateService.name);
  /**
   * Last snapshot THIS pod wrote. Not the cache — only a fallback for when
   * Redis is unreachable, so the leader keeps serving its own recent snapshot
   * instead of rebuilding on every request during a Redis outage. Always `null`
   * on a pod that has never been leader, which is why it cannot be the cache.
   */
  private lastWritten: QueueHealthSnapshotDTO | null = null;
  private previousWorkerIds: Set<string> | null = null;

  constructor(@Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis) {}

  /**
   * The most recent snapshot any pod has published, or `null` when none is
   * cached (cold cluster, or the key has lapsed — see
   * {@link QUEUE_HEALTH_SNAPSHOT_TTL_SECONDS}). Callers treat `null` as "rebuild".
   */
  async getLatest(): Promise<QueueHealthSnapshotDTO | null> {
    try {
      const raw = await this.redis.get(QUEUE_HEALTH_SNAPSHOT_REDIS_KEY);
      if (raw === null) return null;
      return JSON.parse(raw) as QueueHealthSnapshotDTO;
    } catch (err) {
      // Unreachable Redis or a malformed value (a shape change mid-rolling-deploy).
      // Degrade to this pod's own last write, then to "rebuild" — never throw
      // into an admin request or a poller tick.
      this.logger.warn('queue-health snapshot cache read failed; falling back to local', err);
      return this.lastWritten;
    }
  }

  /**
   * Cache the latest snapshot for the cold-GET path on every pod. Always safe to
   * call (even for a degraded snapshot) and never throws — a failed cache write
   * must not abort the poller tick that still has SSE frames to fan out.
   */
  async setLatest(snapshot: QueueHealthSnapshotDTO): Promise<void> {
    this.lastWritten = snapshot;
    try {
      await this.redis.set(QUEUE_HEALTH_SNAPSHOT_REDIS_KEY, JSON.stringify(snapshot), 'EX', QUEUE_HEALTH_SNAPSHOT_TTL_SECONDS);
    } catch (err) {
      this.logger.warn('queue-health snapshot cache write failed', err);
    }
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

  /** True until this pod has computed its first worker delta — see {@link applyWorkerDelta}. */
  hasWorkerBaseline(): boolean {
    return this.previousWorkerIds !== null;
  }
}
