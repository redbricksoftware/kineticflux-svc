import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { RunPriorityTierENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { PostCommitEnqueueError } from '../../runs/exceptions/postCommitEnqueue.exception.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

/**
 * Redis key prefix for per-message dedup markers. A SET NX on
 * `${POLL_DEDUP_KEY_PREFIX}${triggerId}:${messageId}` gates enqueue so a
 * re-fetched / redelivered message (overlapping polls, a crash before offsets
 * advanced, streaming redelivery after a failed ingest) does not create
 * duplicate FlowRuns. Env-overridable so a shared dev Redis can be namespaced.
 */
export const POLL_DEDUP_KEY_PREFIX = process.env.POLL_DEDUP_KEY_PREFIX ?? 'kf:poll-dedup:';

/**
 * TTL (seconds) for a dedup marker. Must comfortably exceed the longest
 * plausible redelivery window; capped so the keyspace self-cleans.
 */
export const POLL_DEDUP_TTL_SECONDS = 86_400;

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
 * Shared per-message ingest path for polling AND streaming triggers:
 * Redis SET-NX dedup marker → one FlowRun enqueue → marker release on enqueue
 * failure so redelivery retries it. Extracted from
 * TriggerPollScheduler.executePoll (RUNNER-PERF-007) so the stream runtime
 * reuses identical semantics.
 */
@Injectable()
export class TriggerMessageIngest {
  private readonly logger = new Logger(TriggerMessageIngest.name);

  constructor(
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    private readonly enqueue: RunsEnqueueService,
  ) {}

  /**
   * Throws when no run was created (after best-effort marker release) — the
   * caller decides whether that holds a cursor (polling) or an offset
   * (streaming).
   */
  async ingest(trigger: IngestTriggerRef, message: IngestMessage, triggeredBy: RunTriggerENUM): Promise<IngestOutcome> {
    const dedupKey = `${POLL_DEDUP_KEY_PREFIX}${trigger.triggerId}:${message.id}`;
    try {
      // NX => only sets (returns 'OK') the first time; null on a repeat.
      const claimed = await this.redis.set(dedupKey, '1', 'EX', POLL_DEDUP_TTL_SECONDS, 'NX');
      if (claimed !== 'OK') {
        return 'DUPLICATE';
      }
    } catch (err) {
      // If the dedup check itself fails, fall through and enqueue: at-least-once
      // delivery is safer than silently dropping a message on a Redis hiccup.
      this.logger.warn('Dedup check failed; enqueuing without dedup', { err, triggerId: trigger.triggerId, messageId: message.id });
    }

    try {
      await this.enqueue.enqueue({
        organizationId: trigger.organizationId,
        flowId: trigger.flowId,
        triggeredBy,
        triggerId: trigger.triggerId,
        triggerVertexId: trigger.vertexId,
        inputs: {
          [trigger.vertexId]: {
            messageId: message.id,
            body: message.body,
            metadata: message.metadata ?? {},
          },
        },
        priorityTier: RunPriorityTierENUM.DEFAULT,
      });
      return 'ENQUEUED';
    } catch (err) {
      // The run IS committed; only its queue hand-off failed, and the runs
      // reconciler re-enqueues it. Releasing the marker (or rethrowing, which
      // makes the source redeliver) would create a second run for this message.
      if (err instanceof PostCommitEnqueueError) {
        this.logger.warn(`Run ${err.flowRunId} committed but its queue hand-off failed; keeping the dedup marker, the reconciler will enqueue it`, { triggerId: trigger.triggerId, messageId: message.id });
        return 'ENQUEUED';
      }
      // Release the claimed marker so redelivery retries this message rather
      // than treating the failed enqueue as "seen".
      await this.redis.del(dedupKey).catch(() => undefined);
      throw err;
    }
  }
}
