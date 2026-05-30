// svc/src/platform/queue-health/services/queueHealthPoller.service.ts
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { Redis } from 'ioredis';
import { HEALTH_REDIS_TOKEN } from '../../health/healthRedis.provider.js';
import { KFEventEmitterV2 } from '../../../shared/events/kfEventEmitterV2.service.js';
import type { PlatformWorkerTransitionPayload, QueueHealthEventDTO, QueueHealthSnapshotDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { QueueHealthSnapshotService } from './queueHealthSnapshot.service.js';
import { QueueHealthStateService } from './queueHealthState.service.js';
import { QueueHealthSseBroadcasterService } from './queueHealthSseBroadcaster.service.js';

const LOCK_KEY = 'kf:queue-health:poller-leader';
const LOCK_TTL_MS = 12_000;

@Injectable()
export class QueueHealthPollerService {
  private readonly log = new Logger('QueueHealthPoller');

  constructor(
    private readonly snapshotSvc: QueueHealthSnapshotService,
    private readonly state: QueueHealthStateService,
    private readonly sse: QueueHealthSseBroadcasterService,
    private readonly events: KFEventEmitterV2,
    @Inject(HEALTH_REDIS_TOKEN) private readonly redis: Redis,
    @Inject('QUEUE_HEALTH_POLLER_POD_ID') private readonly podId: string,
  ) {}

  @Cron('*/5 * * * * *', { name: 'platform-queue-health-poller' })
  async tick(): Promise<void> {
    await this.runOnce();
  }

  async runOnce(): Promise<void> {
    const acquired = await this.redis.set(LOCK_KEY, this.podId, 'PX', LOCK_TTL_MS, 'NX');
    if (acquired !== 'OK') return;

    let snapshot: QueueHealthSnapshotDTO;
    try {
      snapshot = await this.snapshotSvc.build();
    } catch (err) {
      this.log.error('queue_health_snapshot_failed', err as Error);
      return;
    }

    const isCold = this.state.getLatest() === null;
    const delta = this.state.applySnapshot(snapshot);

    if (isCold) {
      this.sse.push({ type: 'snapshot', at: snapshot.generatedAt, snapshot });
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
      const evt: QueueHealthEventDTO = { type: 'workerOffline', at: snapshot.generatedAt, worker: { workerId: id } as never };
      this.sse.push(evt);
      const payload: PlatformWorkerTransitionPayload = { workerId: id, prev: 'online', next: 'offline', queue: null, version: 'unknown', at: snapshot.generatedAt };
      this.events.emit('platform.worker.transition', payload);
    }
  }
}
