// svc/src/platform/health/services/healthTransitionWriter.service.ts
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import { uuidv7 } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../../shared/events/kfEventEmitterV2.service.js';
import { RedisFanoutBus } from '../../../shared/eventing/redisFanoutBus.service.js';
import { HEALTH_TRANSITIONS_FANOUT_CHANNEL } from '../../../shared/eventing/fanout.constants.js';
import type { ComputedTransition } from './healthState.service.js';
import { cleanAndCut } from '../../../shared/cleanAndCut.js';

interface QueuedTransition extends ComputedTransition {
  id: string;
}

// Cap on the in-memory queue of transitions awaiting persistence during a
// backing-store outage. Sized to cover the longest plausible Postgres outage
// at the current probe cadence (10s) without runaway memory growth — 1000
// entries ≈ 2.8h of nonstop flapping across every probed entity.
const PENDING_QUEUE_CAP = 1000;

@Injectable()
export class HealthTransitionWriterService implements OnApplicationBootstrap {
  private readonly log = new Logger('HealthTransitionWriter');
  private readonly pending: QueuedTransition[] = [];

  constructor(
    @InjectRepository(PlatformHealthTransition) private readonly repo: Repository<PlatformHealthTransition>,
    private readonly events: KFEventEmitterV2,
    private readonly bus: RedisFanoutBus,
  ) {}

  /**
   * SVC-BUG-212: the pending queue previously drained ONLY by piggybacking on
   * the next *successful* write(). Under a write-path-only outage (or after
   * leadership moved and this pod stopped receiving writes) queued transitions
   * stranded indefinitely. Drain once at boot and on a timer so recovery does
   * not depend on fresh traffic. Not leader-gated — every pod drains its own
   * process-local queue; drainPending is a no-op when empty.
   */
  async onApplicationBootstrap(): Promise<void> {
    await this.drainPending();
  }

  @Interval(30_000)
  async retryPending(): Promise<void> {
    if (this.pending.length > 0) await this.drainPending();
  }

  /**
   * Persists a probed transition. Designed to survive a Postgres outage —
   * including the case where the outage IS Postgres itself, which is the
   * one event we most need to record.
   *
   * Ordering of effects, intentional:
   *   1. WAL log line — stdout pino is process-local and survives any DB
   *      outage. This is the durable record when (3) fails.
   *   2. Live broadcast — event emit + SSE fan-out fire BEFORE the DB write,
   *      so connected clients see the transition even while the DB is down.
   *      The id is generated app-side (uuidv7, time-ordered) so the SSE
   *      payload is complete pre-persist. The fan-out goes to Redis rather
   *      than to this pod's `Subject`, because this method only ever runs on
   *      the pod holding the sticky health-poller leader lock while the admin
   *      watching the console is on an arbitrary pod (ADR 2026-08-02, P2).
   *      `RedisFanoutBus.publish` never throws, so a Redis outage cannot
   *      break the WAL line or the persist below.
   *   3. DB persist — on success, drain any queued transitions in FIFO
   *      order, preserving each row's original id and `atTs`. On failure,
   *      enqueue and never throw — the next successful write drains.
   */
  async write(t: ComputedTransition): Promise<void> {
    const queued: QueuedTransition = { ...t, id: uuidv7() };
    const payload = this.toPayload(queued);

    if (payload.toStatus === 'down') {
      this.log.warn('health-transition WAL entry', { event: 'health.transition.wal', transition: payload });
    } else {
      this.log.log('health-transition WAL entry', { event: 'health.transition.wal', transition: payload });
    }
    this.events.emit('platform.health.transition', payload);
    await this.bus.publish(HEALTH_TRANSITIONS_FANOUT_CHANNEL, payload);

    try {
      await this.repo.save(this.toRow(queued));
      this.log.log('health transition', { transition: payload });
      await this.drainPending();
    } catch (err) {
      this.enqueuePending(queued, err);
    }
  }

  private async drainPending(): Promise<void> {
    while (this.pending.length > 0) {
      const next = this.pending[0];
      try {
        await this.repo.save(this.toRow(next));
        this.log.log('health transition (drained from queue)', { transition: this.toPayload(next), queueDepth: this.pending.length - 1 });
        this.pending.shift();
      } catch (err) {
        this.log.warn('health-transition queue drain stalled', { event: 'health.transition.drain.failed', queueDepth: this.pending.length, err: cleanAndCut((err as Error).message, 200) });
        return;
      }
    }
  }

  private enqueuePending(t: QueuedTransition, err: unknown): void {
    if (this.pending.length >= PENDING_QUEUE_CAP) {
      const dropped = this.pending.shift();
      this.log.error('health-transition queue overflow — dropping oldest entry', { event: 'health.transition.wal.overflow', dropped: dropped && this.toPayload(dropped) });
    }
    this.pending.push(t);
    this.log.warn('health-transition persist failed; queued for retry', {
      event: 'health.transition.persist.failed',
      transition: this.toPayload(t),
      queueDepth: this.pending.length,
      err: cleanAndCut((err as Error).message, 200),
    });
  }

  /** Exposed for tests — read-only depth probe. */
  pendingDepth(): number {
    return this.pending.length;
  }

  private toRow(t: QueuedTransition): Partial<PlatformHealthTransition> {
    return {
      id: t.id,
      entityId: t.entityId,
      fromStatus: t.fromStatus,
      toStatus: t.toStatus,
      atTs: t.atTs,
      errorSummary: t.errorSummary,
    };
  }

  private toPayload(t: QueuedTransition): {
    id: string;
    entityId: string;
    fromStatus: ComputedTransition['fromStatus'];
    toStatus: ComputedTransition['toStatus'];
    atTs: string;
    errorSummary: string | null;
  } {
    return {
      id: t.id,
      entityId: t.entityId,
      fromStatus: t.fromStatus,
      toStatus: t.toStatus,
      atTs: t.atTs.toISOString(),
      errorSummary: t.errorSummary,
    };
  }
}
