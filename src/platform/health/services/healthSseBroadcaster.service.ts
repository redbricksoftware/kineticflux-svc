import { Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';
import { Subject } from 'rxjs';
import type { HealthTransitionDTO } from '@kineticflux/shared-dto/platform/healthTransition.dto';
import { RedisFanoutBus, type FanoutSubscription } from '../../../shared/eventing/redisFanoutBus.service.js';
import { HEALTH_TRANSITIONS_FANOUT_CHANNEL } from '../../../shared/eventing/fanout.constants.js';

/**
 * Local sink for the platform-health SSE surface (ADR 2026-08-02, P2).
 *
 * `subject$` is still the delivery mechanism and `PlatformHealthController.events()`
 * is untouched; what feeds it is `kf:health:transitions` on `RedisFanoutBus`
 * rather than a direct in-process call from `HealthTransitionWriter`. Before
 * that, the writer ran only on the pod holding the sticky `health:poller-leader`
 * lock, so at N replicas roughly (N−1)/N of admins watching the health console
 * saw **nothing, ever** — while the UI still showed a connected indicator. The
 * 30 s `usePlatformHealth` snapshot poll kept the page correct, so the loss was
 * latency plus a lying indicator rather than wrong data; the poll stays as the
 * required fallback for the fire-and-forget bus.
 *
 * Subscribed for the whole process lifetime rather than refcounted on
 * connections (the way P1/P5 are). Three reasons, all specific to this surface:
 * there is no per-connection registry to refcount against — the controller pipes
 * straight off the shared `Subject`, so refcounting would mean changing the
 * controller, which this step deliberately does not touch; the volume is a
 * message per actual status flip, so an idle pod parses nothing; and an
 * always-on subscription removes the SUBSCRIBE-ack race a lazy one would open at
 * connection time, during which a transition would be silently missed.
 */
@Injectable()
export class HealthSseBroadcasterService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(HealthSseBroadcasterService.name);
  readonly subject$ = new Subject<HealthTransitionDTO>();
  private busSub: FanoutSubscription | null = null;

  constructor(private readonly bus: RedisFanoutBus) {}

  onApplicationBootstrap(): void {
    if (this.busSub) return;
    this.busSub = this.bus.subscribe<HealthTransitionDTO>(HEALTH_TRANSITIONS_FANOUT_CHANNEL, (t) => {
      this.deliverLocal(t);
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
   * Push one transition into this pod's local `Subject`. Fed by the bus
   * subscription in {@link onApplicationBootstrap} — deliberately NOT public, so
   * a producer cannot reintroduce the single-pod path: calling it directly would
   * reach only admins parked on the calling pod, which is the exact defect this
   * surface was converted to fix. Producers publish on
   * `HEALTH_TRANSITIONS_FANOUT_CHANNEL` instead.
   */
  private deliverLocal(t: HealthTransitionDTO): void {
    try {
      this.subject$.next(t);
    } catch (err) {
      // A throwing downstream SSE consumer must not kill the bus handler.
      this.logger.warn('health transition fan-in failed', err);
    }
  }
}
