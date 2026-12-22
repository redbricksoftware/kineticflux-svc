// svc/src/platform/queue-health/services/queueHealthPoller.service.ts
import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { RedisLeaderLockService } from '../../../shared/redisLeaderLock.js';
import { withTimeout } from '../../../shared/withTimeout.js';
import { KFEventEmitterV2 } from '../../../shared/events/kfEventEmitterV2.service.js';
import type { PlatformWorkerTransitionPayload, QueueHealthEventDTO, WorkerRowDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { RedisFanoutBus } from '../../../shared/eventing/redisFanoutBus.service.js';
import { QUEUE_HEALTH_FANOUT_CHANNEL } from '../../../shared/eventing/fanout.constants.js';
import { QueueHealthSnapshotService, type QueueHealthBuildResult } from './queueHealthSnapshot.service.js';
import { QueueHealthStateService } from './queueHealthState.service.js';

// Lock name (namespaced to kf:leaderlock:<name> by the shared util).
const LOCK_NAME = 'queue-health:poller-leader';
// TTL set comfortably above the 5s cron interval so the sticky holder's per-tick
// renew always precedes expiry (SVC-BUG-210/229). A crashed leader's key lapses
// after 20s and a peer takes over. NOT released per tick — only on shutdown.
const LOCK_TTL_MS = 20_000;
// Bound the leader-lock round-trip itself so a Redis blip on the SHARED client
// (deliberately NOT reconfigured) can't hang the tick (R4).
const LOCK_RACE_TIMEOUT_MS = 3_000;
// After this a cycle counts as stuck and the next tick may start one.
const CYCLE_LIMIT_MS = 15_000;

@Injectable()
export class QueueHealthPollerService implements OnApplicationShutdown {
  private readonly log = new Logger('QueueHealthPoller');
  private running = false;

  constructor(
    private readonly snapshotSvc: QueueHealthSnapshotService,
    private readonly state: QueueHealthStateService,
    private readonly bus: RedisFanoutBus,
    private readonly events: KFEventEmitterV2,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron('*/5 * * * * *', { name: 'platform-queue-health-poller' })
  async tick(): Promise<void> {
    await this.runOnce();
  }

  /**
   * Release leadership on graceful shutdown so a redeploy hands the lock over
   * fast instead of waiting out the 20s TTL. We hold-and-renew across ticks and
   * NEVER release mid-tick (SVC-BUG-229: releasing every tick churned leadership
   * and corrupted the process-local worker delta).
   */
  async onApplicationShutdown(): Promise<void> {
    await this.leaderLock.release(LOCK_NAME);
  }

  async runOnce(): Promise<void> {
    // Sticky leader: the holder renews the lock each tick (acquireOrRenew) and
    // keeps leadership; peers see false and skip. A Redis rejection OR a >3s
    // round-trip is treated as "not leader" — skip this tick without an
    // unhandled rejection (R4; the SHARED client backing this lock is left
    // untouched, so this per-call race is the only bound). Pre-aborted-signal
    // note: withTimeout is setTimeout-based with no AbortSignal, so no
    // synchronous abort check is required before the race.
    const won = await withTimeout(this.leaderLock.acquireOrRenew(LOCK_NAME, LOCK_TTL_MS), LOCK_RACE_TIMEOUT_MS, () => false).catch(() => false);
    if (!won) return;
    // After the renewal, so that a long cycle does not cost us the leadership.
    if (this.running) return;
    this.running = true;
    const cycle = { givenUp: false };
    try {
      await withTimeout(this.runCycle(cycle), CYCLE_LIMIT_MS, () => {
        cycle.givenUp = true;
        this.log.warn(`queue health cycle still running after ${CYCLE_LIMIT_MS}ms — giving it up`);
      });
    } finally {
      this.running = false;
    }
  }

  /** `givenUp` turns true when a newer cycle may run: from then on this one's snapshot is old. */
  private async runCycle(cycle: { givenUp: boolean }): Promise<void> {
    // build() is internally per-probe timeout-guarded and yields a (possibly
    // degraded) envelope rather than rejecting. Keep a defensive catch; on the
    // (unexpected) throw path we simply skip — the sticky leader retries next
    // tick without releasing the lock (no leadership churn).
    let result: QueueHealthBuildResult;
    try {
      result = await this.snapshotSvc.build();
    } catch (err) {
      this.log.error('queue_health_snapshot_failed', err as Error);
      return;
    }
    if (cycle.givenUp) return;
    const { snapshot, degraded } = result;

    // "Cold" is a property of THIS pod's worker baseline, not of the (now
    // cluster-wide) snapshot cache: on a leadership handover the cache is warm
    // while the new leader's baseline is empty, and transitions must still be
    // suppressed for that first tick. applyWorkerDelta also returns an empty
    // delta on a cold baseline, so this is belt-and-braces — but reading the
    // cache for it would have quietly become the wrong question.
    const isCold = !this.state.hasWorkerBaseline();
    await this.state.setLatest(snapshot);

    // Always broadcast the latest snapshot (cold or warm; degraded or not).
    // Published to Redis rather than pushed into this pod's Subject: this method
    // only runs on the sticky leader, while the admin watching the console is on
    // an arbitrary pod (ADR 2026-08-02, P3). publish() never throws.
    await this.bus.publish(QUEUE_HEALTH_FANOUT_CHANNEL, { type: 'snapshot', at: snapshot.generatedAt, snapshot } satisfies QueueHealthEventDTO);

    // SVC-BUG-229: a degraded (empty) workers read must never look like "all
    // workers offline". Skip the delta entirely — do NOT touch the baseline and
    // do NOT emit any worker transitions when the workers probe degraded.
    // Nor may an old snapshot move the baseline back. Once the delta is taken, its
    // events are sent in any case: no later cycle would see these transitions again.
    if (degraded.workers || cycle.givenUp) return;

    const delta = this.state.applyWorkerDelta(snapshot.workers);

    // Cold tick seeds the baseline; emit no transitions on it.
    if (isCold) return;

    for (const w of delta.online) {
      const evt: QueueHealthEventDTO = { type: 'workerOnline', at: snapshot.generatedAt, worker: w };
      await this.bus.publish(QUEUE_HEALTH_FANOUT_CHANNEL, evt);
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
      await this.bus.publish(QUEUE_HEALTH_FANOUT_CHANNEL, evt);
      const payload: PlatformWorkerTransitionPayload = { workerId: id, prev: 'online', next: 'offline', queue: null, version: 'unknown', at: snapshot.generatedAt };
      this.events.emit('platform.worker.transition', payload);
    }
  }
}
