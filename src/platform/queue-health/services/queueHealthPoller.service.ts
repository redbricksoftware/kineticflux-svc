// svc/src/platform/queue-health/services/queueHealthPoller.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { KFEventEmitterV2 } from '../../../shared/events/kfEventEmitterV2.service.js';
import type { PlatformWorkerTransitionPayload, QueueHealthEventDTO, QueueHealthSnapshotDTO, WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { QueueHealthSnapshotService } from './queueHealthSnapshot.service.js';
import { QueueHealthStateService } from './queueHealthState.service.js';
import { QueueHealthSseBroadcasterService } from './queueHealthSseBroadcaster.service.js';

// Lock name (namespaced to kf:leaderlock:<name> by the shared util).
const LOCK_NAME = 'queue-health:poller-leader';
const LOCK_TTL_MS = 12_000;

@Injectable()
export class QueueHealthPollerService {
  private readonly log = new Logger('QueueHealthPoller');

  constructor(
    private readonly snapshotSvc: QueueHealthSnapshotService,
    private readonly state: QueueHealthStateService,
    private readonly sse: QueueHealthSseBroadcasterService,
    private readonly events: KFEventEmitterV2,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron('*/5 * * * * *', { name: 'platform-queue-health-poller' })
  async tick(): Promise<void> {
    await this.runOnce();
  }

  async runOnce(): Promise<void> {
    // Multi-pod safe: only the leader builds/broadcasts the snapshot this tick.
    // Treat a Redis rejection the same as "not acquired" — skip this tick without
    // throwing an unhandled rejection (mirrors healthPoller pattern, svc-26-F1).
    const acquired = await this.leaderLock.acquire(LOCK_NAME, LOCK_TTL_MS).catch(() => false);
    if (!acquired) return;

    let snapshot: QueueHealthSnapshotDTO;
    try {
      snapshot = await this.snapshotSvc.build();
    } catch (err) {
      this.log.error('queue_health_snapshot_failed', err as Error);
      // Release the lock on failure so the next 5s tick can re-acquire and retry.
      await this.leaderLock.release(LOCK_NAME).catch(() => undefined);
      return;
    }

    const isCold = this.state.getLatest() === null;
    const delta = this.state.applySnapshot(snapshot);

    if (isCold) {
      this.sse.push({ type: 'snapshot', at: snapshot.generatedAt, snapshot });
      // Release so the next tick can re-acquire — snapshots should refresh at ~5s
      // cadence, not be blocked by the 12s TTL (svc-27-F1).
      await this.leaderLock.release(LOCK_NAME).catch(() => undefined);
      return;
    }

    this.sse.push({ type: 'snapshot', at: snapshot.generatedAt, snapshot });
    for (const w of delta.online) {
      const evt: QueueHealthEventDTO = { type: 'workerOnline', at: snapshot.generatedAt, worker: w };
      this.sse.push(evt);
      const payload: PlatformWorkerTransitionPayload = { workerId: w.workerId, prev: 'offline', next: 'online', queue: w.queue, version: w.version, at: snapshot.generatedAt };
      this.events.emit('platform.worker.transition', payload);
    }
    for (const id of delta.offline) {
      // For a workerOffline event the full WorkerRowDTO is unavailable — the
      // worker has left the BullMQ worker set and its runtime state is gone.
      // Build a minimal stub with sentinel defaults so the event is typed
      // correctly without an `as never` escape hatch. Consumers that process
      // workerOffline events MUST rely solely on `workerId`; the other fields
      // carry these sentinels and MUST NOT be used for display.
      const offlineWorkerStub: WorkerRowDTO = {
        workerId: id,
        queue: null,
        version: 'unknown',
        startedAt: snapshot.generatedAt,
        state: 'idle',
        currentJob: null,
      };
      const evt: QueueHealthEventDTO = { type: 'workerOffline', at: snapshot.generatedAt, worker: offlineWorkerStub };
      this.sse.push(evt);
      const payload: PlatformWorkerTransitionPayload = { workerId: id, prev: 'online', next: 'offline', queue: null, version: 'unknown', at: snapshot.generatedAt };
      this.events.emit('platform.worker.transition', payload);
    }

    // Release the lock so the next 5s tick can re-acquire. Without this, the
    // 12s TTL means snapshots only refresh every ~12s instead of every ~5s
    // (svc-27-F1: poller cron fires every 5s but never releases the 12s lock).
    await this.leaderLock.release(LOCK_NAME).catch(() => undefined);
  }
}
