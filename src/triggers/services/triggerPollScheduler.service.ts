import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Repository } from 'typeorm';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { Flow, Trigger, TriggerKindENUM, TriggerPollCursor } from '@kineticflux/shared-dto';
import { RunTriggerENUM, RunPriorityTierENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';

/**
 * Vendor poll function signature. Mirrors runner's PollFunction type — kept
 * local to avoid an import from runner dist for a pure type.
 */
export interface TriggerPollConfig {
  vendor: string;
  componentName: string;
  config: Record<string, unknown>;
}

export interface PollMessage {
  id: string;
  body: unknown;
  metadata?: Record<string, string>;
}

export interface PollResult {
  messages: PollMessage[];
  nextCursor?: string;
}

/**
 * Options threaded into every poll invocation. Mirrors runner's `PollOptions`
 * (runner/dist/engine/triggers/polling/types) — kept local to avoid importing
 * runner dist for a pure type, but MUST stay structurally identical or the
 * registered runner poll functions won't assign to the map.
 *
 * `signal` aborts an in-flight poll when the worker is shutting down or the
 * per-poll deadline elapses; long-poll SDK calls (e.g. SQS WaitTimeSeconds=20)
 * forward it to their client so a cancel does not block for the full window.
 */
export interface PollOptions {
  signal: AbortSignal;
  cursor?: string;
}

export type PollFunction = (config: TriggerPollConfig, creds: unknown, opts: PollOptions) => Promise<PollResult>;

export const TRIGGER_POLL_QUEUE = 'trigger-poll';

/**
 * Redis key prefix for per-message poll dedup markers. A SET NX on
 * `${POLL_DEDUP_KEY_PREFIX}${triggerId}:${messageId}` gates enqueue so a poll
 * that re-fetches the same message (overlapping polls, a crash before the
 * cursor advanced, or a vendor that re-delivers) does not create duplicate
 * FlowRuns. Env-overridable so a shared dev Redis can be namespaced.
 */
export const POLL_DEDUP_KEY_PREFIX = process.env.POLL_DEDUP_KEY_PREFIX ?? 'kf:poll-dedup:';

/**
 * TTL (seconds) for a poll dedup marker. Must comfortably exceed the longest
 * plausible poll interval so a message seen on poll N is still deduped on poll
 * N+1; capped so the keyspace self-cleans. 24h covers MAX_POLL_INTERVAL_MS
 * (5m) with wide margin.
 */
export const POLL_DEDUP_TTL_SECONDS = 86_400;

/** Default poll interval in milliseconds. */
const DEFAULT_POLL_INTERVAL_MS = 30_000;
/** Minimum allowed poll interval. */
const MIN_POLL_INTERVAL_MS = 10_000;
/** Maximum allowed poll interval. */
const MAX_POLL_INTERVAL_MS = 300_000;

/**
 * Per-poll execution deadline (ms). Bounds a single `executePoll` so a hung
 * vendor call (or a long-poll that never returns) cannot run unbounded and
 * hold a worker slot. Comfortably exceeds the longest long-poll window any
 * connector uses (SQS WaitTimeSeconds=20). Env-overridable for tuning.
 */
const POLL_EXECUTION_TIMEOUT_MS = Number(process.env.POLL_EXECUTION_TIMEOUT_MS ?? 60_000);

export interface PollJobData {
  triggerId: string;
  organizationId: string;
}

/**
 * Manages BullMQ repeatable jobs for POLLING-kind triggers.
 *
 * On application bootstrap, reconciles the set of active BullMQ repeatable
 * jobs against the enabled POLLING triggers in the database: missing jobs are
 * created, orphaned jobs (triggers disabled/deleted since last boot) are removed.
 *
 * Connector modules register their poll function via `registerPollFunction`
 * keyed by `vendor.componentName`. When a job fires, `executePoll` resolves
 * the function, pulls cursor state, calls the vendor, then enqueues one flow
 * run per returned message and advances the cursor.
 */
@Injectable()
export class TriggerPollScheduler implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(TriggerPollScheduler.name);
  private readonly pollFunctions = new Map<string, PollFunction>();
  /**
   * Aborted once on application shutdown. Combined (via `AbortSignal.any`) with
   * a per-poll timeout so every in-flight poll cancels when the worker is
   * draining for a rolling deploy.
   */
  private readonly shutdownController = new AbortController();

  constructor(
    @InjectRepository(Trigger, 'read')
    private readonly triggersRead: Repository<Trigger>,
    @InjectRepository(Trigger)
    private readonly triggersWrite: Repository<Trigger>,
    @InjectRepository(TriggerPollCursor, 'read')
    private readonly cursorsRead: Repository<TriggerPollCursor>,
    @InjectRepository(TriggerPollCursor)
    private readonly cursorsWrite: Repository<TriggerPollCursor>,
    @InjectQueue(TRIGGER_POLL_QUEUE)
    private readonly pollQueue: Queue<PollJobData>,
    private readonly enqueue: RunsEnqueueService,
    private readonly connectorInstanceInternal: ConnectorInstanceInternalService,
    private readonly events: KFEventEmitterV2,
  ) {}

  /**
   * Register a vendor poll function. Called by connector modules at startup.
   * Key format: `vendor.componentName` (e.g. `sqs.SqsReceiveMessages`).
   */
  registerPollFunction(vendor: string, componentName: string, fn: PollFunction): void {
    const key = `${vendor}.${componentName}`;
    this.pollFunctions.set(key, fn);
    this.logger.log(`Registered poll function: ${key}`);
  }

  async onApplicationBootstrap(): Promise<void> {
    await this.reconcileRepeatableJobs();
  }

  onApplicationShutdown(): void {
    // Cancel any in-flight poll so long-poll SDK calls don't block the drain.
    // BullMQ queues are torn down by the BullMQ module; nothing else explicit needed.
    this.shutdownController.abort();
  }

  /**
   * Load all enabled POLLING triggers whose flow is not soft-deleted and
   * reconcile BullMQ repeatable jobs. Jobs for triggers no longer active are
   * removed; missing jobs for active triggers are created.
   */
  private async reconcileRepeatableJobs(): Promise<void> {
    let activeTriggers: Array<{ triggerId: string; organizationId: string; config: Record<string, unknown> }>;
    try {
      const rows = await this.triggersRead
        .createQueryBuilder('trigger')
        .comment('@cross-org: poll scheduler reconciles all orgs')
        .innerJoin(Flow, 'flow', 'flow.flowId = trigger.flowId AND flow.deletedDate IS NULL')
        .where('trigger.kind = :kind', { kind: TriggerKindENUM.POLLING })
        .andWhere('trigger.enabled = true')
        .select(['trigger.triggerId', 'trigger.organizationId', 'trigger.config'])
        .getRawMany<{ trigger_triggerId: string; trigger_organizationId: string; trigger_config: Record<string, unknown> }>();

      activeTriggers = rows.map((r) => ({
        triggerId: r.trigger_triggerId,
        organizationId: r.trigger_organizationId,
        config: r.trigger_config ?? {},
      }));
    } catch (err) {
      this.logger.error('Failed to load active POLLING triggers for reconciliation', { err, context: 'reconcileRepeatableJobs' });
      return;
    }

    const activeIds = new Set(activeTriggers.map((t) => t.triggerId));

    // Remove orphaned jobs.
    let existingJobs: Awaited<ReturnType<Queue['getRepeatableJobs']>>;
    try {
      existingJobs = await this.pollQueue.getRepeatableJobs();
    } catch (err) {
      this.logger.error('Failed to list repeatable poll jobs', { err });
      return;
    }

    for (const job of existingJobs) {
      const jobTriggerId = job.name;
      if (!activeIds.has(jobTriggerId)) {
        try {
          await this.pollQueue.removeRepeatableByKey(job.key);
          this.logger.log(`Removed orphaned poll job for triggerId=${jobTriggerId}`);
        } catch (err) {
          this.logger.warn('Failed to remove orphaned poll job', { err, triggerId: jobTriggerId });
        }
      }
    }

    // Add missing jobs.
    const existingJobNames = new Set(existingJobs.map((j) => j.name));
    for (const trigger of activeTriggers) {
      if (!existingJobNames.has(trigger.triggerId)) {
        try {
          await this.addRepeatableJob(trigger.triggerId, trigger.organizationId, trigger.config);
        } catch (err) {
          this.logger.warn('Failed to add poll job during reconciliation', { err, triggerId: trigger.triggerId });
        }
      }
    }

    this.logger.log(`Poll job reconciliation complete: ${activeTriggers.length} active triggers, ${existingJobs.length} existing jobs`);
  }

  /**
   * Schedule a BullMQ repeatable job for a POLLING trigger.
   *
   * W14: BullMQ deduplicates repeatable jobs by (name, every) key.  When the
   * poll interval changes, the old job persists under the old key — two jobs
   * fire for the same trigger.  To prevent that, we remove any existing
   * repeatable job for this triggerId before adding the new one.  The remove
   * is best-effort: if it fails we log and proceed (the reconciler on next
   * boot will clean up the orphan).
   */
  async scheduleTrigger(trigger: { triggerId: string; organizationId: string; config: Record<string, unknown> }): Promise<void> {
    // Remove any pre-existing job for this trigger so an interval change
    // does not leave a stale job alongside the new one.
    try {
      const existing = await this.pollQueue.getRepeatableJobs();
      const old = existing.find((j) => j.name === trigger.triggerId);
      if (old) {
        await this.pollQueue.removeRepeatableByKey(old.key);
        this.logger.debug(`Removed old poll job before reschedule triggerId=${trigger.triggerId} oldKey=${old.key}`);
      }
    } catch (err) {
      this.logger.warn('Failed to remove old poll job before reschedule — proceeding', { err, triggerId: trigger.triggerId });
    }

    await this.addRepeatableJob(trigger.triggerId, trigger.organizationId, trigger.config);
    await this.events.sendMessage('trigger.poll_scheduled', {
      triggerId: trigger.triggerId,
      organizationId: trigger.organizationId,
    });
    this.logger.log(`Scheduled poll job for triggerId=${trigger.triggerId}`);
  }

  /**
   * Remove the BullMQ repeatable job for a POLLING trigger.
   */
  async unscheduleTrigger(triggerId: string): Promise<void> {
    const jobs = await this.pollQueue.getRepeatableJobs();
    const job = jobs.find((j) => j.name === triggerId);
    if (job) {
      await this.pollQueue.removeRepeatableByKey(job.key);
      this.logger.log(`Unscheduled poll job for triggerId=${triggerId}`);
    }
    await this.events.sendMessage('trigger.poll_unscheduled', { triggerId });
  }

  /**
   * Core poll execution. Called by the BullMQ processor when a job fires.
   *
   * 1. Load trigger (org-scoped).
   * 2. Resolve connector instance credentials.
   * 3. Load cursor.
   * 4. Call vendor poll function.
   * 5. Enqueue a flow run per message.
   * 6. Update cursor if nextCursor returned.
   */
  async executePoll(triggerId: string, organizationId: string): Promise<void> {
    // 1. Load trigger — must scope by organizationId per org-filter guard.
    const trigger = await this.triggersRead.findOne({
      where: { triggerId, organizationId, kind: TriggerKindENUM.POLLING, enabled: true },
    });
    if (!trigger) {
      this.logger.warn('Poll job fired for unknown or disabled trigger — skipping', { triggerId, organizationId });
      return;
    }

    const config = trigger.config;
    const vendor = config['vendor'] as string | undefined;
    const componentName = config['componentName'] as string | undefined;

    if (!vendor || !componentName) {
      this.logger.warn('POLLING trigger config missing vendor or componentName — skipping', { triggerId, organizationId, config });
      return;
    }

    // 2. Resolve credentials via the connector instance.
    const connectorInstanceId = config['connectorInstanceId'] as string | undefined;
    let creds: unknown = null;
    if (connectorInstanceId) {
      try {
        // G2: scope the resolution to the trigger's org so a poll job can never
        // resolve a connector instance that belongs to another tenant.
        creds = await this.connectorInstanceInternal.resolveCredentialsEnvelope(connectorInstanceId, organizationId);
      } catch (err) {
        this.logger.error('Failed to resolve connector credentials for poll trigger', { err, triggerId, organizationId, connectorInstanceId });
        return;
      }
    }

    // 3. Load cursor.
    const cursorRow = await this.cursorsRead.findOne({
      where: { triggerId, organizationId },
    });
    const cursor = cursorRow?.cursorValue ?? undefined;

    // 4. Look up poll function.
    const pollKey = `${vendor}.${componentName}`;
    const pollFn = this.pollFunctions.get(pollKey);
    if (!pollFn) {
      this.logger.warn('No poll function registered for key — skipping', { triggerId, organizationId, pollKey });
      return;
    }

    // 5. Execute poll. Abort on worker shutdown or once the per-poll deadline
    // elapses, whichever comes first — the vendor poll function forwards the
    // signal to its SDK client so long-polls cancel promptly.
    const signal = AbortSignal.any([this.shutdownController.signal, AbortSignal.timeout(POLL_EXECUTION_TIMEOUT_MS)]);
    let result: Awaited<ReturnType<PollFunction>>;
    try {
      result = await pollFn({ vendor, componentName, config }, creds, { signal, cursor });
    } catch (err) {
      this.logger.error('Poll function threw an error', { err, triggerId, organizationId, pollKey });
      return;
    }

    if (!result.messages.length) {
      this.logger.debug('Poll returned 0 messages', { triggerId, organizationId, pollKey });
      return;
    }

    // 6. Enqueue one flow run per message, deduped per (trigger, message).
    // A Redis SET NX marker makes re-fetching the same message idempotent:
    // overlapping polls, a crash between enqueue and cursor advance, or a
    // vendor that re-delivers a message will not spawn duplicate FlowRuns.
    // bullmq's Queue.client getter resolves to bullmq's own IRedisClient,
    // whose narrower `.set` overload rejects the EX/NX form; assert through
    // unknown to the ioredis Redis it is at runtime.
    const redis = (await this.pollQueue.client) as unknown as Redis;
    let anyEnqueueFailed = false;
    for (const message of result.messages) {
      const dedupKey = `${POLL_DEDUP_KEY_PREFIX}${trigger.triggerId}:${message.id}`;
      try {
        // NX => only sets (returns 'OK') the first time; null on a repeat.
        const claimed = await redis.set(dedupKey, '1', 'EX', POLL_DEDUP_TTL_SECONDS, 'NX');
        if (claimed !== 'OK') {
          this.logger.debug('Skipping already-seen poll message', { triggerId, organizationId, messageId: message.id });
          continue;
        }
      } catch (err) {
        // If the dedup check itself fails, fall through and enqueue: at-least-once
        // delivery is safer than silently dropping a message on a Redis hiccup.
        this.logger.warn('Poll dedup check failed; enqueuing without dedup', { err, triggerId, messageId: message.id });
      }

      try {
        await this.enqueue.enqueue({
          organizationId,
          flowId: trigger.flowId,
          triggeredBy: RunTriggerENUM.POLLING,
          triggerId: trigger.triggerId,
          inputs: {
            [trigger.vertexId]: {
              messageId: message.id,
              body: message.body,
              metadata: message.metadata ?? {},
            },
          },
          priorityTier: RunPriorityTierENUM.DEFAULT,
        });
      } catch (err) {
        this.logger.error('Failed to enqueue flow run for poll message', { err, triggerId, organizationId, messageId: message.id });
        anyEnqueueFailed = true;
        // The dedup marker was already claimed; release it so the next poll can
        // retry this message rather than treating the failed enqueue as "seen".
        await redis.del(dedupKey).catch(() => undefined);
      }
    }

    // 7. Advance cursor if provided — but ONLY if every message enqueued
    // successfully (M22). Advancing past a message we failed to enqueue would
    // make the next poll start *after* it, so the vendor never re-delivers it
    // and the released dedup marker is useless. Holding the cursor lets the
    // next poll re-fetch from the same point; the dedup markers we DID claim
    // keep the already-enqueued messages from being processed twice.
    if (result.nextCursor !== undefined && !anyEnqueueFailed) {
      await this.cursorsWrite.upsert(
        {
          triggerId,
          organizationId,
          cursorValue: result.nextCursor,
        },
        ['triggerId'],
      );
    } else if (anyEnqueueFailed) {
      this.logger.warn('Holding poll cursor: at least one enqueue failed this cycle — will re-poll from the same cursor', { triggerId, organizationId });
    }

    this.logger.log('Poll complete', { triggerId, organizationId, messageCount: result.messages.length, nextCursor: result.nextCursor, cursorAdvanced: result.nextCursor !== undefined && !anyEnqueueFailed });
  }

  private async addRepeatableJob(triggerId: string, organizationId: string, config: Record<string, unknown>): Promise<void> {
    const rawInterval = typeof config['pollIntervalMs'] === 'number' ? config['pollIntervalMs'] : DEFAULT_POLL_INTERVAL_MS;
    const every = Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, rawInterval));

    await this.pollQueue.add(triggerId, { triggerId, organizationId } satisfies PollJobData, {
      repeat: { every },
      jobId: `poll:${triggerId}`,
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 86400 },
    });
  }
}
