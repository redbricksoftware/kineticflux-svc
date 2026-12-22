import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { InjectQueue } from '@nestjs/bullmq';
import { Repository } from 'typeorm';
import { Queue } from 'bullmq';
import { Flow, Organization, Trigger, TriggerKindENUM, TriggerPollCursor } from '@kineticflux/shared-dto';
import { RunTriggerENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import { TriggerMessageIngest, type IngestTriggerRef } from './triggerMessageIngest.service.js';
import { POLLS_PER_ORG, TriggerPollGate } from './triggerPollGate.service.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { withTimeout } from '../../shared/withTimeout.js';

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
  /** How often the source has delivered this message, this time included. */
  deliveries?: number;
  /** After how many deliveries the source gives up on it. Infinity: never. Undefined: cannot be read. */
  deliveryLimit?: () => Promise<number | undefined>;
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
  /**
   * Durable-ingest callback for sources that delete or acknowledge messages (SQS,
   * Pub/Sub). Resolves only when the message has its flow run; the poll function
   * acknowledges exactly the messages whose call resolved. A rejection with
   * `stopBatch: true` tells it to stop and give the rest back at once.
   */
  onMessage: (msg: PollMessage) => Promise<void>;
  /** Receive a message only when the one before is done. */
  oneAtATime?: boolean;
  /** How long an empty source may be waited on, in seconds. */
  maxWaitSeconds?: number;
}

export type PollFunction = (config: TriggerPollConfig, creds: unknown, opts: PollOptions) => Promise<PollResult>;

export const TRIGGER_POLL_QUEUE = 'trigger-poll';

/** Default poll interval in milliseconds. */
const DEFAULT_POLL_INTERVAL_MS = 30_000;
/** Minimum allowed poll interval. */
const MIN_POLL_INTERVAL_MS = 10_000;
/** Maximum allowed poll interval. */
const MAX_POLL_INTERVAL_MS = 300_000;

function pollIntervalMs(config: Record<string, unknown>): number {
  const raw = typeof config['pollIntervalMs'] === 'number' ? config['pollIntervalMs'] : DEFAULT_POLL_INTERVAL_MS;
  return Math.min(MAX_POLL_INTERVAL_MS, Math.max(MIN_POLL_INTERVAL_MS, raw));
}

/**
 * How long a poll may wait on an empty source. SQS takes at most 20 s, and the
 * longer it is, the sooner a message is seen while the poll is open. Not 0: such a
 * receive asks only some of the SQS servers and can miss a waiting message.
 */
const MAX_EMPTY_POLL_WAIT_S = 20;
const MIN_EMPTY_POLL_WAIT_S = 1;
/** What a poll holds its place for besides that wait, until the next one has it. */
const POLL_OVERHEAD_S = 2;

/**
 * Per-poll execution deadline (ms). Bounds a single `executePoll` so a hung
 * vendor call (or a long-poll that never returns) cannot run unbounded and
 * hold a worker slot. Comfortably exceeds the longest long-poll window any
 * connector uses (SQS WaitTimeSeconds=20). Env-overridable for tuning.
 *
 * Number(env)-fail-open sweep: a malformed value used to silently resolve to
 * NaN, which disables the deadline (`Promise.race` timers never fire).
 * Refuse to boot on a bad operator-set value instead.
 */
const POLL_EXECUTION_TIMEOUT_MS = requirePosIntEnv('POLL_EXECUTION_TIMEOUT_MS', process.env.POLL_EXECUTION_TIMEOUT_MS, 60_000);

/** For a poll function that ignores its signal: how long after the deadline it is given up. */
const POLL_GIVE_UP_AFTER_MS = 30_000;

/** Reasons that pass by themselves. Every other one waits for a person. */
const PASSING_BLOCK_REASONS = new Set(['BUDGET_CHECK_UNAVAILABLE', 'DATABASE_UNAVAILABLE']);
/** How long one poll keeps received messages through such an outage. Well within their lease (120 s). */
const OUTAGE_WAIT_MS = 30_000;
const OUTAGE_RECHECK_MS = 2_000;

/**
 * Deliveries after which a message that is still in its queue is reported to the
 * organization. The first ones are left to a short outage or a crash, unless the
 * queue itself gives up sooner.
 */
const STUCK_AFTER_DELIVERIES = 3;
/** The same when the queue has a limit that the connection may not read. */
const STUCK_AFTER_DELIVERIES_UNKNOWN_LIMIT = 2;

/** Event raised when messages keep coming back; the alerts module turns it into an alert. */
export const TRIGGER_MESSAGE_STUCK_EVENT = 'trigger.message_stuck';

export interface TriggerMessageStuckPayload {
  organizationId: string;
  flowId: string;
  triggerId: string;
  vendor: string;
  /** Messages reported by this poll. */
  count: number;
  /** One of them, for the lookup in the vendor's console. */
  sampleMessageId: string;
  deliveries: number;
  reason: string;
}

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
/**
 * Bound on the boot-time repeatable-job reconcile. Generous relative to the
 * SUBSCRIBE bound because this one legitimately does DB work plus a handful of
 * BullMQ round-trips before it is done.
 */
const RECONCILE_TIMEOUT_MS = 10_000;

/** Sentinel distinguishing the timeout branch from a real completion. */
const RECONCILE_TIMED_OUT = Symbol('RECONCILE_TIMED_OUT');

/** Short reason for the alert. Never the message content. */
function describeError(err: unknown): string {
  return `No run could be created: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
}

/** Tells the poll function that no message can get a run now: see runner's PollOptions.onMessage. */
class PollBatchStoppedError extends Error {
  readonly stopBatch = true;
  constructor(reason: string) {
    super(`Not ingested: ${reason}`);
  }
}

@Injectable()
export class TriggerPollScheduler implements OnApplicationBootstrap, OnModuleDestroy {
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
    private readonly connectorInstanceInternal: ConnectorInstanceInternalService,
    private readonly events: KFEventEmitterV2,
    private readonly ingest: TriggerMessageIngest,
    private readonly enqueueService: RunsEnqueueService,
    private readonly gate: TriggerPollGate,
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
    // Bounded (RES-SVC-2 idiom). `reconcileRepeatableJobs` awaits BullMQ
    // commands, and BullMQ's connection carries `maxRetriesPerRequest: null`,
    // so against a down Redis `getRepeatableJobs()` NEVER SETTLES — verified
    // directly against a closed port. This hook runs inside `app.init()`, so an
    // unbounded await here means the HTTP port is never bound and svc does not
    // start; the per-call try/catch blocks inside the reconcile are dead code
    // because nothing ever rejects. Same class as the two XGROUP CREATE hangs
    // and the rate-limit-alert SUBSCRIBE.
    //
    // Skipping the reconcile is the strictly better failure: repeatable jobs
    // stay as the previous boot left them until the next reconcile, which is
    // degraded polling — against not booting at all.
    const outcome = await withTimeout<void | typeof RECONCILE_TIMED_OUT>(this.reconcileRepeatableJobs(), RECONCILE_TIMEOUT_MS, () => RECONCILE_TIMED_OUT);
    if (outcome === RECONCILE_TIMED_OUT) {
      this.logger.warn(`kf_poll_reconcile_timed_out: repeatable-job reconcile did not complete within ${RECONCILE_TIMEOUT_MS}ms (Redis unreachable?) — continuing boot with the existing schedule`);
    }
  }

  onModuleDestroy(): void {
    // Cancel any in-flight poll so long-poll SDK calls don't block the drain.
    // Must precede the worker drain, which ShutdownCoordinator runs in
    // beforeApplicationShutdown — Nest finishes every onModuleDestroy first.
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
   * 2. Ask whether it may start runs. If not, the source is not touched.
   * 3. Resolve connector instance credentials.
   * 4. Load cursor.
   * 5. Call vendor poll function. A source that acknowledges messages hands them
   *    to `onMessage`, and acknowledges those that got their run.
   * 6. Enqueue a flow run per returned message (sources read through a cursor).
   * 7. Update cursor if nextCursor returned and no message failed.
   *
   * A message without a run always stays in its source, or behind the cursor.
   *
   * `waitedMs` is how long this poll had to wait for one of its organization's places.
   */
  async executePoll(triggerId: string, organizationId: string, waitedMs = 0): Promise<void> {
    // 1. Load trigger — must scope by organizationId per org-filter guard.
    const trigger = await this.triggersRead.findOne({
      where: { triggerId, organizationId, kind: TriggerKindENUM.POLLING, enabled: true },
    });
    if (!trigger) {
      this.logger.warn('Poll job fired for unknown or disabled trigger — skipping', { triggerId, organizationId });
      return;
    }

    // Polling takes messages from some vendors for good, and a suspended
    // organization could not start the runs. Leave them where they are.
    if (!(await this.triggersRead.manager.existsBy(Organization, { organizationId, isActive: true }))) {
      this.logger.debug('Organization is suspended: not polling', { triggerId, organizationId });
      return;
    }

    const config = trigger.config;
    const vendor = config['vendor'] as string | undefined;
    const componentName = config['componentName'] as string | undefined;

    if (!vendor || !componentName) {
      this.logger.warn('POLLING trigger config missing vendor or componentName — skipping', { triggerId, organizationId, config });
      return;
    }

    // A batch had to be given back a moment ago. Trying again at once would only
    // use up delivery attempts.
    const { paused, oneAtATime } = await this.gate.allowance(triggerId);
    if (paused) {
      KFMetrics.triggerPollBlocked.add(1, { vendor, reason: 'PAUSED' });
      this.logger.debug('Poll skipped: the trigger is paused after a batch it had to give back', { triggerId, organizationId });
      return;
    }

    // 2. Do not take messages that cannot get a run: a disabled or unpublished
    // flow, an inactive organization, no credits, no answer about credits. They
    // wait in the queue, and receiving them would use up their delivery attempts.
    const blockReason = await this.enqueueService.messageTriggerBlockReason(organizationId, trigger.flowId, trigger.vertexId);
    if (blockReason) {
      KFMetrics.triggerPollBlocked.add(1, { vendor, reason: blockReason });
      this.logger.log(`Poll skipped, messages stay in the source: ${blockReason}`, { triggerId, organizationId, flowId: trigger.flowId });
      return;
    }

    // 3. Resolve credentials via the connector instance.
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

    // 4. Load cursor.
    const cursorRow = await this.cursorsRead.findOne({
      where: { triggerId, organizationId },
    });
    const cursor = cursorRow?.cursorValue ?? undefined;
    const maxWaitSeconds = await this.emptyPollWaitSeconds(organizationId, waitedMs > pollIntervalMs(config));

    // Look up poll function.
    const pollKey = `${vendor}.${componentName}`;
    const pollFn = this.pollFunctions.get(pollKey);
    if (!pollFn) {
      this.logger.warn('No poll function registered for key — skipping', { triggerId, organizationId, pollKey });
      return;
    }

    const ref: IngestTriggerRef = { triggerId: trigger.triggerId, organizationId, flowId: trigger.flowId, vertexId: trigger.vertexId };
    const stuck: Array<{ messageId: string; deliveries: number; reason: string }> = [];
    let delivered = 0;
    let anyEnqueueFailed = false;
    let blocked: string | null = null;

    const noteUnsettled = async (message: PollMessage, reason: string): Promise<void> => {
      const counted = await this.ingest.countUnsettledDelivery(triggerId, message.id);
      // The source also counts deliveries that failed for another reason.
      const deliveries = Math.max(counted, message.deliveries ?? 0);
      let isStuck = counted >= STUCK_AFTER_DELIVERIES;
      if (!isStuck && message.deliveryLimit) {
        const limit = await message.deliveryLimit().catch(() => undefined);
        // Its last delivery: after this one the message leaves for the dead-letter queue.
        isStuck = limit === undefined ? counted >= STUCK_AFTER_DELIVERIES_UNKNOWN_LIMIT : deliveries >= limit;
      }
      if (isStuck) stuck.push({ messageId: message.id, deliveries, reason });
    };

    // 5. Execute poll. Abort on worker shutdown or once the per-poll deadline
    // elapses, whichever comes first — the vendor poll function forwards the
    // signal to its SDK client so long-polls cancel promptly.
    const signal = AbortSignal.any([this.shutdownController.signal, AbortSignal.timeout(POLL_EXECUTION_TIMEOUT_MS)]);
    const askBlockReason = (): Promise<string | null> => this.enqueueService.messageTriggerBlockReason(organizationId, trigger.flowId, trigger.vertexId).catch(() => 'DATABASE_UNAVAILABLE');

    // Giving a message back costs it a delivery attempt, holding it costs nothing.
    let outageWaitLeftMs = OUTAGE_WAIT_MS;
    const waitOutOutage = async (reason: string | null): Promise<string | null> => {
      while (reason && PASSING_BLOCK_REASONS.has(reason) && outageWaitLeftMs > 0 && !signal.aborted) {
        const askedAt = Date.now();
        await new Promise((resolve) => setTimeout(resolve, OUTAGE_RECHECK_MS));
        reason = await askBlockReason();
        outageWaitLeftMs -= Date.now() - askedAt;
      }
      return reason;
    };

    const onMessage = async (message: PollMessage): Promise<void> => {
      if (blocked) throw new PollBatchStoppedError(blocked);
      delivered++;
      for (;;) {
        try {
          const outcome = await this.ingest.ingest(ref, message, RunTriggerENUM.POLLING);
          // Its run exists, so an earlier acknowledgement did not arrive. Once is a
          // crash; again and again means the credentials may not remove messages.
          if (outcome === 'DUPLICATE') await noteUnsettled(message, 'Its run was created, but the message could not be removed from the queue. Check that the connection may delete (SQS) or acknowledge (Pub/Sub) messages.');
          return;
        } catch (err) {
          // Not the error object: a database error carries the message content in its
          // parameters, and this repeats on every redelivery.
          this.logger.error('Failed to enqueue flow run for poll message; it stays in the source', { error: describeError(err), triggerId, organizationId, messageId: message.id });
          // Did the whole trigger stop being able to start runs, or is it this one
          // message? Only the second kind is worth reporting, and only the first
          // makes it pointless to try the rest of the batch.
          const reason = await askBlockReason();
          const remaining = await waitOutOutage(reason);
          if (reason && !remaining && !signal.aborted) continue;
          if (reason) {
            // Without a remaining reason the poll was aborted just as the outage ended.
            blocked = remaining ?? 'POLL_ENDED';
            if (remaining) await this.gate.pause(triggerId);
            throw new PollBatchStoppedError(blocked);
          }
          await noteUnsettled(message, describeError(err));
          throw err;
        }
      }
    };

    let result: Awaited<ReturnType<PollFunction>>;
    try {
      const outcome = await withTimeout<PollResult | null>(pollFn({ vendor, componentName, config }, creds, { signal, cursor, onMessage, oneAtATime, maxWaitSeconds }), POLL_EXECUTION_TIMEOUT_MS + POLL_GIVE_UP_AFTER_MS, () => null);
      if (!outcome) {
        blocked = 'POLL_GIVEN_UP';
        this.logger.error('Poll function did not return after its deadline; giving it up', { triggerId, organizationId, pollKey });
        return;
      }
      result = outcome;
    } catch (err) {
      this.logger.error('Poll function threw an error', { err, triggerId, organizationId, pollKey });
      return;
    } finally {
      await this.reportStuck(ref, vendor, stuck);
    }

    if (!result.messages.length && delivered === 0) {
      this.logger.debug('Poll returned 0 messages', { triggerId, organizationId, pollKey });
      return;
    }

    // 6. Enqueue one flow run per returned message, deduped per (trigger, message)
    // via the shared ingest path (TriggerMessageIngest).
    for (const message of result.messages) {
      try {
        const outcome = await this.ingest.ingest(ref, message, RunTriggerENUM.POLLING);
        if (outcome === 'DUPLICATE') {
          this.logger.debug('Skipping already-seen poll message', { triggerId, organizationId, messageId: message.id });
        }
      } catch (err) {
        this.logger.error('Failed to enqueue flow run for poll message', { err, triggerId, organizationId, messageId: message.id });
        anyEnqueueFailed = true;
      }
    }

    // 7. Advance cursor if provided — but ONLY if every message enqueued
    // successfully (M22). Advancing past a message we failed to enqueue would
    // make the next poll start *after* it, so the vendor never re-delivers it.
    // Holding the cursor lets the next poll re-fetch from the same point; the
    // run ids reserved for the messages that did enqueue keep them from being
    // processed twice.
    // A failed onMessage does not hold it: that message stays in its queue or
    // subscription, which has no position that could move past it.
    if (result.nextCursor !== undefined && !anyEnqueueFailed) {
      await this.cursorsWrite.upsert(
        {
          triggerId,
          organizationId,
          cursorValue: result.nextCursor,
        },
        ['triggerId'],
      );
    } else if (result.nextCursor !== undefined) {
      this.logger.warn('Holding poll cursor: at least one enqueue failed this cycle — will re-poll from the same cursor', { triggerId, organizationId });
    }

    this.logger.log('Poll complete', { triggerId, organizationId, messageCount: delivered + result.messages.length, nextCursor: result.nextCursor, cursorAdvanced: result.nextCursor !== undefined && !anyEnqueueFailed });
  }

  /** One event per poll, not one per message. Best-effort: it must not fail the poll. */
  private async reportStuck(ref: IngestTriggerRef, vendor: string, stuck: Array<{ messageId: string; deliveries: number; reason: string }>): Promise<void> {
    if (stuck.length === 0) return;
    const worst = stuck.reduce((a, b) => (b.deliveries > a.deliveries ? b : a));
    this.logger.warn(`${stuck.length} message(s) keep coming back`, { ...ref, ...worst });
    await this.events
      .sendMessage(TRIGGER_MESSAGE_STUCK_EVENT, {
        organizationId: ref.organizationId,
        flowId: ref.flowId,
        triggerId: ref.triggerId,
        vendor,
        count: stuck.length,
        sampleMessageId: worst.messageId,
        deliveries: worst.deliveries,
        reason: worst.reason,
      } satisfies TriggerMessageStuckPayload)
      .catch((err: unknown) => this.logger.warn('Failed to report stuck messages', { err, triggerId: ref.triggerId }));
  }

  /**
   * The organization's polls share a few places. An empty poll may hold one only as
   * long as all of them can be polled at their interval; beyond that, messages in the
   * other queues wait (svc-906-02). This never makes more than one request per
   * interval and empty queue, which is what the customer configured.
   *
   * `behind`: this one waited longer than its interval all the same, for example
   * because other sources do not answer and hold their places for a minute.
   */
  private async emptyPollWaitSeconds(organizationId: string, behind: boolean): Promise<number> {
    if (behind) return MIN_EMPTY_POLL_WAIT_S;
    try {
      const rows = await this.triggersRead
        .createQueryBuilder('trigger')
        .innerJoin(Flow, 'flow', 'flow.flowId = trigger.flowId AND flow.deletedDate IS NULL')
        .where('trigger.organizationId = :organizationId', { organizationId })
        .andWhere('trigger.kind = :kind', { kind: TriggerKindENUM.POLLING })
        .andWhere('trigger.enabled = true')
        .select(['trigger.config'])
        .getRawMany<{ trigger_config: Record<string, unknown> | null }>();
      const pollsPerSecond = rows.reduce((sum, row) => sum + 1000 / pollIntervalMs(row.trigger_config ?? {}), 0);
      const fits = Math.floor(POLLS_PER_ORG / pollsPerSecond - POLL_OVERHEAD_S);
      return Math.min(MAX_EMPTY_POLL_WAIT_S, Math.max(MIN_EMPTY_POLL_WAIT_S, fits));
    } catch (err) {
      this.logger.warn('Could not count the polling triggers of the organization; waiting only briefly', { err, organizationId });
      return MIN_EMPTY_POLL_WAIT_S;
    }
  }

  private async addRepeatableJob(triggerId: string, organizationId: string, config: Record<string, unknown>): Promise<void> {
    await this.pollQueue.add(triggerId, { triggerId, organizationId } satisfies PollJobData, {
      repeat: { every: pollIntervalMs(config) },
      jobId: `poll:${triggerId}`,
      removeOnComplete: { age: 3600 },
      removeOnFail: { age: 86400 },
    });
  }
}
