/**
 * SchedulePollerService — the exactly-once core of the Scheduled Flow Runs feature.
 *
 * The per-trigger `nextFireAt` column IS the lease. Every svc pod runs a
 * ~10s interval tick (env `SCHEDULE_POLL_INTERVAL_SECONDS`). Each tick:
 *   1. CHEAP UNLOCKED read of due candidates (`pickDueScheduleTriggers`).
 *   2. For each candidate, a per-trigger CLAIM transaction (`claimAndFire`):
 *      `SELECT ... FOR UPDATE SKIP LOCKED` + re-check `nextFireAt <= now`, then
 *      advance `nextFireAt` (via `cronNext`) AND insert the FlowRun in the SAME
 *      transaction.
 *   3. BullMQ enqueue happens POST-commit (back in `runOnce`).
 *
 * The atomic `nextFireAt` advance under the row lock is what guarantees
 * exactly-once across horizontally-scaled pods: two pods can't both claim the
 * same due trigger because the second sees the advanced `nextFireAt` (or skips
 * the row that the first pod holds via SKIP LOCKED).
 *
 * Missed-tick semantics: `cronNext(cron, tz, now)` returns the next fire strictly
 * after `now`, so a `nextFireAt` far in the past fires ONCE and jumps to the next
 * future cron instant — no backfill of every missed tick.
 *
 * Do NOT remove the `flow.deletedDate IS NULL` join condition from the candidate
 * query (flow soft-delete spec §5).
 */
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { Flow, FlowRun, RunPriorityTierENUM, RunStatusENUM, Trigger, TriggerKindENUM } from '@kineticflux/shared-dto';
import type { ScheduleTriggerConfig } from '@kineticflux/shared-dto';
import { RunsEnqueueService, type QueueDescriptor } from '../../runs/services/runsEnqueue.service.js';
import { cronNext } from './scheduleCron.util.js';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';

const CANDIDATE_LIMIT = posIntEnv(process.env.SCHEDULE_CANDIDATE_LIMIT, 200);
const OVERLAP_LOOKBACK_MS = posIntEnv(process.env.SCHEDULE_OVERLAP_LOOKBACK_MS, 24 * 60 * 60 * 1000);
const POLL_INTERVAL_SECONDS = posIntEnv(process.env.SCHEDULE_POLL_INTERVAL_SECONDS, 10);
const POLLER_NAME = 'schedule-poller';

@Injectable()
export class SchedulePollerService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('SchedulePoller');

  constructor(
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly enqueue: RunsEnqueueService,
    private readonly scheduler: SchedulerRegistry,
  ) {}

  onModuleInit(): void {
    const ref = setInterval(() => {
      void this.runOnce();
    }, POLL_INTERVAL_SECONDS * 1000);
    this.scheduler.addInterval(POLLER_NAME, ref);
    this.log.log(`schedule poller registered: every ${POLL_INTERVAL_SECONDS}s`);
  }

  onModuleDestroy(): void {
    try {
      this.scheduler.deleteInterval(POLLER_NAME);
    } catch {
      // not registered (e.g. init never ran in a unit test) — nothing to clear
    }
  }

  /**
   * One poll cycle: read due candidates unlocked, then claim+fire each in its own
   * transaction, then enqueue the resulting BullMQ job POST-commit. A claim/fire
   * failure for one trigger is logged and retried on the next tick — it never
   * aborts the whole cycle.
   */
  async runOnce(now: Date = new Date()): Promise<void> {
    const candidates = await this.pickDueScheduleTriggers(now);
    for (const c of candidates) {
      try {
        const descriptor = await this.claimAndFire(c.triggerId, now);
        if (descriptor) await this.enqueue.enqueueRun(descriptor);
      } catch (err) {
        this.log.warn(`schedule claim/fire failed (retry next tick): trigger=${c.triggerId} ${(err as Error).message}`);
      }
    }
  }

  /**
   * Cheap UNLOCKED candidate read. SCHEDULE-kind, enabled, due, on a published +
   * not-soft-deleted flow. KEEP the `flow.deletedDate IS NULL` join.
   */
  async pickDueScheduleTriggers(now: Date = new Date()): Promise<Array<{ triggerId: string }>> {
    const rows = await this.triggersRead
      .createQueryBuilder('trigger')
      // System poller intentionally scans ALL orgs for due triggers — no
      // organizationId predicate. Mark it cross-org so installMissingOrgFilterGuard
      // (dev/CI/staging) doesn't reject the tenant-scoped `flows` join. Matches the
      // runsReconciler pattern; the guard's CROSS_ORG_MARKER_RX matches `@cross-org:`.
      .comment('@cross-org: system schedule poller scans due SCHEDULE triggers across all orgs')
      .innerJoin(Flow, 'flow', 'flow.flowId = trigger.flowId AND flow.deletedDate IS NULL AND flow.publishedVersionId IS NOT NULL')
      .where('trigger.kind = :kind', { kind: TriggerKindENUM.SCHEDULE })
      .andWhere('trigger.enabled = true')
      .andWhere('trigger.nextFireAt IS NOT NULL')
      .andWhere('trigger.nextFireAt <= :now', { now })
      .orderBy('trigger.nextFireAt', 'ASC')
      .limit(CANDIDATE_LIMIT)
      .select(['trigger.triggerId'])
      .getRawMany<{ trigger_triggerId: string }>();
    return rows.map((r) => ({ triggerId: r.trigger_triggerId }));
  }

  /**
   * Claim one trigger in its own transaction: `FOR UPDATE SKIP LOCKED` + re-check
   * `nextFireAt <= now`, advance `nextFireAt` AND insert the FlowRun atomically.
   * Returns a QueueDescriptor on a successful fire (caller enqueues post-commit),
   * or null when the trigger was claimed by a peer / disabled / skipped.
   */
  private async claimAndFire(triggerId: string, now: Date): Promise<QueueDescriptor | null> {
    return this.dataSource.transaction(async (em): Promise<QueueDescriptor | null> => {
      const row = await em
        .createQueryBuilder(Trigger, 'trigger')
        .setLock('pessimistic_write')
        .setOnLocked('skip_locked')
        .where('trigger.triggerId = :id', { id: triggerId })
        .andWhere('trigger.kind = :kind', { kind: TriggerKindENUM.SCHEDULE })
        .andWhere('trigger.enabled = true')
        .andWhere('trigger.nextFireAt <= :now', { now })
        .getOne();
      if (!row) return null; // a peer claimed/advanced it, it was disabled, or the row is locked

      // Capture the CLAIMED due time BEFORE we advance the column — this is the
      // instant this fire was due, and is what `scheduledFor` must carry.
      const dueAt = row.nextFireAt ?? now;

      const cfg = row.config as unknown as ScheduleTriggerConfig;
      const tz = cfg.timezone || 'UTC';
      const advanced = cronNext(cfg.cron, tz, now);

      // The advance is staged inside this same transaction — it is the per-fire
      // lease and commits atomically with (or instead of) the FlowRun insert.
      await em.update(Trigger, { triggerId: row.triggerId }, { nextFireAt: advanced, lastTriggeredAt: now });

      // Overlap: SKIP a fire when a previous run for this trigger is still active.
      // The nextFireAt advance above STILL commits, so we don't re-fire next tick.
      if (cfg.overlapPolicy !== 'ALLOW' && (await this.hasActiveRun(em, row.organizationId, row.triggerId, now))) {
        this.log.log(`schedule fire skipped: previous run still active trigger=${row.triggerId}`);
        return null;
      }

      const tier = cfg.priorityTier ? (cfg.priorityTier as RunPriorityTierENUM) : undefined;
      const resolution = await this.enqueue.resolveScheduledKickoffInput(em, row.organizationId, row.flowId, row.triggerId, tier, dueAt, tz, row.vertexId);
      if (!resolution.fire) {
        // FLOW_INTERFACE_SCHEMA_ERROR is not an ordinary skip. Every other
        // reason describes a state somebody chose (disabled, unpublished, over
        // budget, inputs required) and can see in the UI. This one means the
        // flow's PUBLISHED interface was valid when it was saved and stopped
        // deriving underneath it when the I/O vocabulary tightened — the
        // schedule silently stops firing with nobody notified. Counter + WARN
        // here, and the affected flows are listed at
        // `GET /platform/flow-interface-health` (FLOWIO-TYPES-FU f).
        if (resolution.reason === 'FLOW_INTERFACE_SCHEMA_ERROR') {
          KFMetrics.flowInterfaceUnderivable.add(1, { surface: 'schedule_poll' });
          this.log.warn(`schedule fire skipped: flow interface schema not derivable`, {
            organizationId: row.organizationId,
            flowId: row.flowId,
            triggerId: row.triggerId,
            reason: resolution.reason,
          });
        } else if (resolution.reason === 'BUDGET_CHECK_UNAVAILABLE') {
          // SVC-SEC-054 ruling #18. The other exception to the "somebody chose
          // this" rule above: token-svc could not be reached, so the tick was
          // skipped rather than fired unmetered. Deliberately NOT logged as
          // OVER_BUDGET — during an outage that would read as every org
          // simultaneously running out of credits. Counted on
          // `kf.budget_gate.fail_closed_total` inside BudgetGate; the WARN is
          // what ties a silent schedule to the incident in the logs.
          this.log.warn(`schedule fire skipped: credit check unavailable (token-svc degraded) — the next tick will retry`, {
            organizationId: row.organizationId,
            flowId: row.flowId,
            triggerId: row.triggerId,
            reason: resolution.reason,
          });
        } else {
          this.log.log(`schedule fire skipped: trigger=${row.triggerId} reason=${resolution.reason}`);
        }
        return null;
      }

      const { queueDescriptor } = await this.enqueue.kickoffWithinTransaction(em, resolution.input);
      return queueDescriptor;
    });
  }

  /** True iff a non-terminal (QUEUED/RUNNING) run for this trigger exists within the lookback window. */
  private async hasActiveRun(em: EntityManager, organizationId: string, triggerId: string, now: Date): Promise<boolean> {
    const since = new Date(now.getTime() - OVERLAP_LOOKBACK_MS);
    const count = await em
      .getRepository(FlowRun)
      .createQueryBuilder('r')
      .where('r.organizationId = :org', { org: organizationId })
      .andWhere('r.triggerId = :tid', { tid: triggerId })
      .andWhere('r.status IN (:...st)', { st: [RunStatusENUM.QUEUED, RunStatusENUM.RUNNING] })
      .andWhere('r.enqueuedAt > :since', { since })
      .getCount();
    return count > 0;
  }
}
