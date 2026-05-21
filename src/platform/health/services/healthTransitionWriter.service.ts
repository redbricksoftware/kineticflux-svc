// svc/src/platform/health/services/healthTransitionWriter.service.ts
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/dist/platform/platformHealthTransition.entity';
import { uuidv7 } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../../shared/events/ibEventEmitterV2.service';
import { HealthSseBroadcasterService } from './healthSseBroadcaster.service';
import type { ComputedTransition } from './healthState.service';

interface QueuedTransition extends ComputedTransition {
  id: string;
}

// Cap on the in-memory queue of transitions awaiting persistence during a
// backing-store outage. Sized to cover the longest plausible Postgres outage
// at the current probe cadence (10s) without runaway memory growth — 1000
// entries ≈ 2.8h of nonstop flapping across every probed entity.
const PENDING_QUEUE_CAP = 1000;

@Injectable()
export class HealthTransitionWriterService {
  private readonly log = new Logger('HealthTransitionWriter');
  private readonly pending: QueuedTransition[] = [];

  constructor(
    @InjectRepository(PlatformHealthTransition) private readonly repo: Repository<PlatformHealthTransition>,
    private readonly events: KFEventEmitterV2,
    private readonly sse: HealthSseBroadcasterService,
  ) {}

  /**
   * Persists a probed transition. Designed to survive a Postgres outage —
   * including the case where the outage IS Postgres itself, which is the
   * one event we most need to record.
   *
   * Ordering of effects, intentional:
   *   1. WAL log line — stdout pino is process-local and survives any DB
   *      outage. This is the durable record when (3) fails.
   *   2. Live broadcast — event emit + SSE push fire BEFORE the DB write,
   *      so connected clients see the transition even while the DB is down.
   *      The id is generated app-side (uuidv7, time-ordered) so the SSE
   *      payload is complete pre-persist.
   *   3. DB persist — on success, drain any queued transitions in FIFO
   *      order, preserving each row's original id and `atTs`. On failure,
   *      enqueue and never throw — the next successful write drains.
   */
  async write(t: ComputedTransition): Promise<void> {
    const queued: QueuedTransition = { ...t, id: uuidv7() };
    const payload = this.toPayload(queued);

    this.log.warn({ event: 'health.transition.wal', transition: payload }, 'health-transition WAL entry');
    this.events.emit('platform.health.transition', payload);
    this.sse.push(payload);

    try {
      await this.repo.save(this.toRow(queued));
      this.log.log({ transition: payload }, 'health transition');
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
        this.log.log({ transition: this.toPayload(next), queueDepth: this.pending.length - 1 }, 'health transition (drained from queue)');
        this.pending.shift();
      } catch (err) {
        this.log.warn({ event: 'health.transition.drain.failed', queueDepth: this.pending.length, err: (err as Error).message.slice(0, 200) }, 'health-transition queue drain stalled');
        return;
      }
    }
  }

  private enqueuePending(t: QueuedTransition, err: unknown): void {
    if (this.pending.length >= PENDING_QUEUE_CAP) {
      const dropped = this.pending.shift();
      this.log.error({ event: 'health.transition.wal.overflow', dropped: dropped && this.toPayload(dropped) }, 'health-transition queue overflow — dropping oldest entry');
    }
    this.pending.push(t);
    this.log.warn(
      {
        event: 'health.transition.persist.failed',
        transition: this.toPayload(t),
        queueDepth: this.pending.length,
        err: (err as Error).message.slice(0, 200),
      },
      'health-transition persist failed; queued for retry',
    );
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
