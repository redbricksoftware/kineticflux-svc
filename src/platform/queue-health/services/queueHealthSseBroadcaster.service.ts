import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { Subject } from 'rxjs';
import type { QueueHealthEventDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';
import { RedisFanoutBus, type FanoutSubscription } from '../../../shared/eventing/redisFanoutBus.service.js';
import { QUEUE_HEALTH_FANOUT_CHANNEL } from '../../../shared/eventing/fanout.constants.js';

/**
 * Local sink for the queue-health SSE surface (ADR 2026-08-02, P3).
 *
 * `subject$` is still the delivery mechanism and
 * `PlatformQueueHealthEventsController.events()` is untouched; what feeds it is
 * `kf:queue-health:events` on `RedisFanoutBus` rather than a direct in-process
 * call from `QueueHealthPoller`. The poller runs only on the pod holding the
 * sticky `queue-health:poller-leader` lock, so at N replicas roughly (N−1)/N of
 * admins watching the queue console saw nothing at all — and, unlike P2, the
 * 30 s poll fallback did not save them either, because it read a pod-local
 * snapshot cache that was permanently `null` off the leader. That half is fixed
 * in `QueueHealthState`.
 *
 * Subscribed for the whole process lifetime rather than refcounted on
 * connections — same reasoning as `HealthSseBroadcasterService`: no
 * per-connection registry to refcount against without changing the controller,
 * one snapshot every 5 s is nothing to parse, and always-on removes the
 * SUBSCRIBE-ack race at connection open.
 */
@Injectable()
export class QueueHealthSseBroadcasterService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(QueueHealthSseBroadcasterService.name);
  readonly subject$ = new Subject<QueueHealthEventDTO>();
  private busSub: FanoutSubscription | null = null;

  constructor(private readonly bus: RedisFanoutBus) {}

  onApplicationBootstrap(): void {
    if (this.busSub) return;
    this.busSub = this.bus.subscribe<QueueHealthEventDTO>(QUEUE_HEALTH_FANOUT_CHANNEL, (event) => {
      this.deliverLocal(event);
    });
  }

  onApplicationShutdown(): void {
    this.busSub?.unsubscribe();
    this.busSub = null;
  }

  /** Resolves once this pod's SUBSCRIBE has been ACKed — for tests. */
  get ready(): Promise<void> {
    return this.busSub?.ready ?? Promise.resolve();
  }

  /**
   * Push one event into this pod's local `Subject`. Fed by the bus subscription
   * in {@link onApplicationBootstrap} — deliberately NOT public so the poller
   * cannot reintroduce the single-pod path; it publishes on
   * `QUEUE_HEALTH_FANOUT_CHANNEL` instead.
   */
  private deliverLocal(event: QueueHealthEventDTO): void {
    try {
      this.subject$.next(event);
    } catch (err) {
      this.logger.warn('queue-health event fan-in failed', err);
    }
  }
}
