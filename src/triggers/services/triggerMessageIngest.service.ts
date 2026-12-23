import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { RunPriorityTierENUM, RunTriggerENUM, uuidv7 } from '@kineticflux/shared-dto';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { RunAlreadyExistsError } from '../../runs/exceptions/runAlreadyExists.exception.js';
import { RunsEnqueueService, type EnqueueRunInput } from '../../runs/services/runsEnqueue.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

/**
 * Redis key prefix for the run id reserved for a message. The value of
 * `${POLL_DEDUP_KEY_PREFIX}${triggerId}:${messageId}` is the id its flow run has
 * or will have, so every delivery of the message (a redelivery after a crash,
 * overlapping polls, another pod) works towards the SAME run. Env-overridable so
 * a shared dev Redis can be namespaced.
 */
export const POLL_DEDUP_KEY_PREFIX = process.env.POLL_DEDUP_KEY_PREFIX ?? 'kf:poll-dedup:';

/**
 * How long a message is remembered after it was last seen. Must comfortably
 * exceed the longest plausible gap between two deliveries; capped so the keyspace
 * self-cleans, and because Kafka ids (topic-partition-offset) repeat when a topic
 * is recreated.
 */
export const POLL_DEDUP_TTL_SECONDS = 86_400;

/** Counts deliveries of a message that did not end in its removal from the source. */
export const POLL_ATTEMPTS_KEY_PREFIX = `${POLL_DEDUP_KEY_PREFIX}attempts:`;

/** Marker written by releases before run ids were reserved. It says "seen", not which run. */
const LEGACY_MARKER = '1';

export interface IngestTriggerRef {
  triggerId: string;
  organizationId: string;
  flowId: string;
  vertexId: string;
}

export interface IngestMessage {
  id: string;
  body: unknown;
  metadata?: Record<string, string>;
}

export type IngestOutcome = 'ENQUEUED' | 'DUPLICATE';

/**
 * Shared per-message ingest path for polling AND streaming triggers, and for the
 * Zendesk webhook. Extracted
 * from TriggerPollScheduler.executePoll (RUNNER-PERF-007) so the stream runtime
 * reuses identical semantics.
 *
 * Exactly one run per message, over at-least-once delivery: Redis only hands out
 * the run id, and Postgres decides whether that run exists. A crash at any point
 * is therefore safe. Before the commit there is no run, so the redelivery creates
 * it; after the commit the redelivery finds it. (A plain "seen" marker cannot
 * tell the two apart, and lost the message when the crash came between the
 * marker and the commit.)
 */
@Injectable()
export class TriggerMessageIngest {
  private readonly logger = new Logger(TriggerMessageIngest.name);

  constructor(
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    private readonly enqueue: RunsEnqueueService,
  ) {}

  /**
   * Resolves only when the message has its run, so the caller may acknowledge it
   * or move its cursor or offset. Throws when no run was created. `run` replaces
   * what the run is started with, for a source with its own input shape.
   */
  async ingest(
    trigger: IngestTriggerRef,
    message: IngestMessage,
    triggeredBy: RunTriggerENUM,
    run: Pick<EnqueueRunInput, 'inputs' | 'priorityTier'> = {
      inputs: { [trigger.vertexId]: { messageId: message.id, body: message.body, metadata: message.metadata ?? {} } },
      priorityTier: RunPriorityTierENUM.DEFAULT,
    },
  ): Promise<IngestOutcome> {
    return (await this.ingestWithRun(trigger, message, triggeredBy, run)).outcome;
  }

  /** As `ingest`, and says which run it started. */
  async ingestWithRun(trigger: IngestTriggerRef, message: IngestMessage, triggeredBy: RunTriggerENUM, run: Pick<EnqueueRunInput, 'inputs' | 'priorityTier'>): Promise<{ outcome: 'ENQUEUED'; flowRunId: string } | { outcome: 'DUPLICATE' }> {
    const reservation = await this.reserveRunId(trigger.triggerId, message.id);
    if (reservation === 'SEEN') return { outcome: 'DUPLICATE' };
    // Checked before enqueue() and its gates: a message whose run exists is done,
    // even if the flow has been disabled or the credits have run out since.
    if (reservation.seenBefore && (await this.enqueue.runExists(trigger.organizationId, reservation.flowRunId))) {
      return { outcome: 'DUPLICATE' };
    }

    try {
      await this.enqueue.enqueue({
        organizationId: trigger.organizationId,
        flowId: trigger.flowId,
        flowRunId: reservation.flowRunId,
        triggeredBy,
        triggerId: trigger.triggerId,
        triggerVertexId: trigger.vertexId,
        ...run,
      });
      return { outcome: 'ENQUEUED', flowRunId: reservation.flowRunId };
    } catch (err) {
      // Another delivery of this message committed the run while we were at it.
      if (err instanceof RunAlreadyExistsError) return { outcome: 'DUPLICATE' };
      // The run IS committed; only its queue hand-off failed, and the runs
      // reconciler re-enqueues it.
      if (err instanceof PostCommitEnqueueError) {
        this.logger.warn(`Run ${err.flowRunId} committed but its queue hand-off failed; the reconciler will enqueue it`, { triggerId: trigger.triggerId, messageId: message.id });
        return { outcome: 'ENQUEUED', flowRunId: reservation.flowRunId };
      }
      throw err;
    }
  }

  /**
   * Count one more delivery that left the message in its source, and return the
   * total. 0 when Redis is unavailable: the count only drives a warning.
   */
  async countUnsettledDelivery(triggerId: string, messageId: string): Promise<number> {
    const key = `${POLL_ATTEMPTS_KEY_PREFIX}${triggerId}:${messageId}`;
    try {
      const attempts = await this.redis.incr(key);
      await this.redis.expire(key, POLL_DEDUP_TTL_SECONDS);
      return attempts;
    } catch {
      return 0;
    }
  }

  /**
   * Reserve a run id for this message, or read the one an earlier delivery
   * reserved. When Redis is unavailable the run is created without knowing about
   * another one, because a possible second run is better than holding up the source. It
   * has the id all the same: the reservation may have been made without our being told
   * (runner-185-01), and the next delivery then finds this run by it.
   */
  private async reserveRunId(triggerId: string, messageId: string): Promise<{ flowRunId: string; seenBefore: boolean } | 'SEEN'> {
    const key = `${POLL_DEDUP_KEY_PREFIX}${triggerId}:${messageId}`;
    const flowRunId = uuidv7();
    try {
      // A second round only when the key expires between the two commands.
      for (let round = 0; round < 2; round++) {
        // NX => only sets (returns 'OK') the first time; null on a repeat.
        if ((await this.redis.set(key, flowRunId, 'EX', POLL_DEDUP_TTL_SECONDS, 'NX')) === 'OK') {
          return { flowRunId, seenBefore: false };
        }
        // GETEX restarts the clock, so a message that keeps coming back because it
        // cannot be acknowledged is never forgotten in between.
        const reserved = await this.redis.getex(key, 'EX', POLL_DEDUP_TTL_SECONDS);
        if (reserved === LEGACY_MARKER) return 'SEEN';
        if (reserved) return { flowRunId: reserved, seenBefore: true };
      }
      throw new Error('reservation expired twice');
    } catch (err) {
      this.logger.warn('Dedup check failed; enqueuing without dedup', { err, triggerId, messageId });
      return { flowRunId, seenBefore: false };
    }
  }
}
