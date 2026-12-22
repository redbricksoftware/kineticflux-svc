import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import { FlowRun, FlowRunVertexResult, RunStatusENUM, RunPriorityTierENUM, VertexResultStatusENUM, type VertexErrorPayload } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { JOB_OPTS } from './runsEnqueue.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { PLATFORM_INCIDENT_RUN_ERROR } from '../platformIncidentError.util.js';

/**
 * How long a RUNNING run must be heartbeat-silent before we consider it
 * orphaned. Matches the heartbeat interval the runner worker uses (default
 * 30 s) with a 10× safety factor — 5 minutes means a pod had ample time to
 * emit at least 10 heartbeats and didn't, so it's gone.
 *
 * Number(env)-fail-open sweep: `parseInt(env ?? default, 10)` fails OPEN — a
 * typo yields NaN, and every staleness comparison against a NaN threshold is
 * always false, silently DISABLING this boot-time sweeper (the orphaned-run
 * reconciler — see the worker-restart-orphans-runs class of bug). Refuse to
 * boot on a bad operator-set value instead.
 */
const STALE_RUNNING_THRESHOLD_MS = requirePosIntEnv('RUNS_RECONCILER_STALE_MS', process.env.RUNS_RECONCILER_STALE_MS, 5 * 60 * 1000);

/**
 * How long a QUEUED run must sit without a worker picking it up before we
 * treat it as stuck and attempt re-enqueue or fail. Default 10 minutes —
 * enqueue → first-dequeue latency under normal load is < 1s; 10 min is
 * generous even under a depleted worker pool. Override via
 * `RUNS_RECONCILER_QUEUED_MS`.
 */
const STALE_QUEUED_THRESHOLD_MS = requirePosIntEnv('RUNS_RECONCILER_QUEUED_MS', process.env.RUNS_RECONCILER_QUEUED_MS, 10 * 60 * 1000);

/** Longer than a sweep takes, shorter than the interval between sweeps. */
const QUEUED_SWEEP_LOCK = { key: 'cron:runs-queued-sweep', ttlMs: 4 * 60 * 1000 } as const;

/**
 * How many orphaned vertex rows the sweep flips to CANCELLED per UPDATE.
 * Bounds transaction duration / replication lag on the (rare) boot where a
 * large backlog of interrupted runs accumulated. Mirrors the batch sizing of
 * `FlowRunVertexResultService.purgePayloadsOlderThanDays`.
 */
const VERTEX_SWEEP_BATCH_SIZE = requirePosIntEnv('RUNS_RECONCILER_VERTEX_BATCH', process.env.RUNS_RECONCILER_VERTEX_BATCH, 1000);

/**
 * Structured error stamped onto a BUILDING vertex row whose parent run reached
 * a terminal status without the runner ever reporting the vertex's outcome —
 * i.e. the worker died (SIGKILL/OOM/deploy) mid-step. `userMessage: null` keeps
 * the payload shape identical to every consumer-written `error` row
 * (`mapEventToUpsert` always sets all VertexErrorPayload fields), so read-side
 * DTO mapping and the web run-inspector render it like any real vertex error.
 */
export const WORKER_INTERRUPTED_VERTEX_ERROR: VertexErrorPayload = {
  code: 'WORKER_INTERRUPTED',
  message: 'Worker was interrupted before this step reported a result',
  errorType: 'EngineError',
  retryable: false,
  userMessage: null,
};

/**
 * `@cross-org:` marker string reused by the vertex sweep's `.comment(...)`. The
 * missing-org-filter guard (dev/CI only) trips on the `flow_runs` JOIN in the
 * sweep's WHERE (a tenant-scoped table with no org predicate); this marker is
 * how a system reconciler opts a legitimately cross-org query out of the guard.
 */
const VERTEX_SWEEP_CROSS_ORG_COMMENT = '@cross-org: system reconciler cancels orphaned BUILDING vertex rows on terminal runs across all orgs';

/**
 * Batched sweep that closes out orphaned vertex rows. `BUILDING` is the ONLY
 * non-terminal status ever persisted to `flow_run_vertex_results` (verified:
 * `mapEventToUpsert` maps every terminal vertex event to a terminal status, and
 * the payload-stub INSERT in `upsertPayload` is the only other writer — it also
 * writes `BUILDING`; `PENDING`/`TIMED_OUT` are enum members with no wire event,
 * never written). A `BUILDING` row whose parent `flow_runs` row is terminal is
 * therefore a genuine orphan — the worker never emitted vertex-built/-failed.
 *
 * This is the shared WHERE predicate (batch-bounded by `:limit`) matching those
 * orphans. The service feeds it to a QueryBuilder UPDATE (`result.affected` is
 * the reliable batch count — the raw `.query()` return shape for UPDATE differs
 * from SELECT); the int-spec embeds it in a full UPDATE to prove the JOIN +
 * NULL/terminal semantics against real Postgres.
 *
 * Cross-partition safe: `flow_run_vertex_results` is RANGE-partitioned on
 * `createdAt` and `flow_runs` on `enqueuedAt`; matching by `flowRunVertexResultId`
 * value via an `IN (SELECT … JOIN … LIMIT)` subquery (no ON CONFLICT, no
 * partition key) spans partitions — the same shape `purgePayloadsOlderThanDays`
 * uses on this table.
 */
export const ORPHANED_VERTEX_ID_SUBQUERY = `
  "flowRunVertexResultId" IN (
    SELECT vv."flowRunVertexResultId"
      FROM "flow_run_vertex_results" vv
      JOIN "flow_runs" r ON r."flowRunId" = vv."flowRunId"
     WHERE vv."status" = '${VertexResultStatusENUM.BUILDING}'
       AND r."status" IN ('${RunStatusENUM.SUCCEEDED}', '${RunStatusENUM.FAILED}', '${RunStatusENUM.CANCELLED}', '${RunStatusENUM.TIMED_OUT}')
     LIMIT :limit
  )`;

/**
 * Boot-time reconciler for flow_runs rows left RUNNING when the svc pod was
 * killed (rolling deploy, OOM, SIGKILL). The BullMQ worker dies independently;
 * svc never receives a terminal-status write-back, so those rows stay RUNNING
 * forever. The existing retry logic only fires on terminal states, so orphaned
 * rows block autoRetry indefinitely and the UI shows a permanently stuck badge.
 *
 * On every boot we:
 *   1. Query flow_runs WHERE status = RUNNING AND heartbeatAt < (NOW - threshold).
 *      Cross-org is correct here — this is a system reconciler, not a tenant
 *      request (same pattern as the agentDispatcher sweepOfflineRuns).
 *   2. Mark each row FAILED with a structured error payload.
 *   3. Emit run.failed so in-process consumers (agent slot release, retry
 *      policy, audit log) react correctly.
 *
 * Runs OnApplicationBootstrap so reconciliation completes before BullMQ
 * registers worker handlers and starts processing new jobs.
 */
@Injectable()
export class RunsReconcilerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RunsReconcilerService.name);

  constructor(
    @InjectRepository(FlowRun) private readonly runsRepo: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly runsReadRepo: Repository<FlowRun>,
    @InjectRepository(FlowRunVertexResult) private readonly vertexResultsRepo: Repository<FlowRunVertexResult>,
    private readonly events: KFEventEmitterV2,
    @InjectQueue('runs-default') private readonly defaultQueue: Queue,
    @InjectQueue('runs-high') private readonly highQueue: Queue,
    @InjectQueue('runs-low') private readonly lowQueue: Queue,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.reconcileStaleRunningRuns();
    } catch (err) {
      // Never crash the boot — log and proceed. A failed reconciliation is
      // worse than no reconciliation (it would prevent svc from starting).
      this.logger.error('Startup reconciler (RUNNING) failed — svc continuing without run reconciliation', { err });
    }
    try {
      await this.reconcileStaleQueuedRuns();
    } catch (err) {
      this.logger.error('Startup reconciler (QUEUED) failed — svc continuing without QUEUED run reconciliation', { err });
    }
    // Runs LAST — after the run-level sweeps above have force-FAILED heartbeat-
    // stale runs, so a single global vertex sweep covers both pre-existing
    // terminal runs and the ones this same boot pass just marked terminal.
    try {
      await this.reconcileOrphanedVertexRows();
    } catch (err) {
      this.logger.error('Startup reconciler (vertex) failed — svc continuing without vertex reconciliation', { err });
    }
  }

  /**
   * The QUEUED sweep again, on a timer. Boot alone is not enough: a run whose
   * queue hand-off failed is younger than the threshold when the pod restarts
   * right after the outage, and its trigger has already been acknowledged, so
   * nothing else would pick it up until some later boot. Re-adding a run that is
   * simply waiting its turn is a no-op, because the job id is the run id.
   */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweepStaleQueuedRuns(): Promise<void> {
    const won = await this.leaderLock.acquire(QUEUED_SWEEP_LOCK.key, QUEUED_SWEEP_LOCK.ttlMs).catch(() => false);
    if (!won) return;
    try {
      await this.reconcileStaleQueuedRuns({ failUnreachable: false });
    } catch (err) {
      this.logger.error('Periodic QUEUED sweep failed — retrying at the next tick', { err });
    } finally {
      await this.leaderLock.release(QUEUED_SWEEP_LOCK.key).catch(() => undefined);
    }
  }

  /**
   * Exposed for testing. Flips every orphaned `BUILDING` vertex row whose parent
   * run is terminal to `CANCELLED` with a `WORKER_INTERRUPTED` error, in bounded
   * batches. Emits nothing per-row: `flow_run_vertex_results` has no per-vertex
   * lifecycle domain event today (the only vertex-scoped events —
   * `run.vertex.usage_recorded` / `run.cost_rolled_up` — are billing events fired
   * from the usage-recording upsert, not status transitions), so a data-
   * convergence sweep has no event to emit. See {@link ORPHANED_VERTEX_SWEEP_SQL}.
   */
  async reconcileOrphanedVertexRows(): Promise<{ cancelledCount: number }> {
    let cancelledCount = 0;

    // Bound the loop (~batchSize × 1000 rows/boot) as defense against a batch
    // that somehow fails to shrink the candidate set. In practice the WHERE
    // re-selects only BUILDING rows, so each batch flips a fresh set to
    // CANCELLED and the set strictly shrinks until it drains. Mirrors
    // FlowRunVertexResultService.purgePayloadsOlderThanDays.
    for (let i = 0; i < 1_000; i += 1) {
      const result = await this.vertexResultsRepo
        .createQueryBuilder()
        .update(FlowRunVertexResult)
        .set({
          status: VertexResultStatusENUM.CANCELLED,
          error: WORKER_INTERRUPTED_VERTEX_ERROR,
          // Function form → raw SQL: never overwrite an existing finishedAt, and
          // never touch the GENERATED durationMs (Postgres recomputes it).
          finishedAt: () => 'COALESCE("finishedAt", NOW())',
          updatedAt: () => 'NOW()',
        })
        .where(ORPHANED_VERTEX_ID_SUBQUERY, { limit: VERTEX_SWEEP_BATCH_SIZE })
        .comment(VERTEX_SWEEP_CROSS_ORG_COMMENT)
        .execute();

      const affected = result.affected ?? 0;
      cancelledCount += affected;
      if (affected < VERTEX_SWEEP_BATCH_SIZE) break;
      // Brief pause between batches to keep replication lag / lock pressure low.
      await new Promise((r) => setTimeout(r, 100));
    }

    if (cancelledCount > 0) {
      this.logger.warn(`Startup reconciler (vertex): cancelled ${cancelledCount} orphaned BUILDING vertex row(s) on terminal runs → CANCELLED (WORKER_INTERRUPTED)`);
    } else {
      this.logger.log('Startup reconciler (vertex): no orphaned BUILDING vertex rows found');
    }
    return { cancelledCount };
  }

  /**
   * Exposed for testing. Queries stale RUNNING runs (heartbeatAt older than
   * threshold OR heartbeatAt IS NULL) and transitions each to FAILED.
   */
  async reconcileStaleRunningRuns(): Promise<{ reconciledCount: number }> {
    const threshold = new Date(Date.now() - STALE_RUNNING_THRESHOLD_MS);

    // Use the read replica to discover orphan rows — the write below will use
    // the default repo with an org-scoped WHERE so no cross-org clobber is possible.
    // Note: heartbeatAt IS NULL covers runs that started before heartbeat was
    // wired (or worker crashed before the first heartbeat).
    const staleRuns = await this.runsReadRepo
      .createQueryBuilder('run')
      .comment('@cross-org: system reconciler marks stale RUNNING runs FAILED across all orgs')
      .select(['run.flowRunId', 'run.flowId', 'run.organizationId', 'run.actorUserId'])
      .where('run.status = :status', { status: RunStatusENUM.RUNNING })
      .andWhere('(run."heartbeatAt" IS NULL OR run."heartbeatAt" < :threshold)', { threshold })
      .getMany();

    if (staleRuns.length === 0) {
      this.logger.log('Startup reconciler: no orphaned RUNNING runs found');
      return { reconciledCount: 0 };
    }

    this.logger.warn(`Startup reconciler: found ${staleRuns.length} stale RUNNING run(s); marking FAILED`, {
      flowRunIds: staleRuns.map((r) => r.flowRunId),
    });

    let reconciledCount = 0;

    for (const run of staleRuns) {
      const res = await this.runsRepo.update(
        // Guard with organizationId so the update is always org-scoped even in
        // this cross-org sweep context, and status=RUNNING so we never clobber
        // a row the worker legitimately advanced to terminal between our read
        // and this write.
        { flowRunId: run.flowRunId, organizationId: run.organizationId, status: RunStatusENUM.RUNNING },
        {
          status: RunStatusENUM.FAILED,
          finishedAt: new Date(),
          // Named constant, not a literal: auto-diagnosis eligibility gates on this
          // exact type to keep the boot storm out of PAID LLM diagnosis (SVC-DIAG-4).
          error: { type: PLATFORM_INCIDENT_RUN_ERROR.SVC_RESTART, message: 'svc pod restarted while run was active; run marked FAILED by boot-time reconciler' },
        },
      );

      if (res.affected && res.affected > 0) {
        reconciledCount++;
        this.events.emit('run.failed', {
          flowRunId: run.flowRunId,
          flowId: run.flowId,
          organizationId: run.organizationId,
          status: RunStatusENUM.FAILED,
          actorUserId: run.actorUserId ?? null,
        });
        this.logger.warn(`Reconciled stale run ${run.flowRunId} → FAILED`, {
          flowRunId: run.flowRunId,
          org_id: run.organizationId,
        });
      } else {
        // Worker wrote a terminal status between our read and this update — no-op.
        this.logger.debug(`Reconciler: run ${run.flowRunId} was already advanced past RUNNING — skipping`, {
          flowRunId: run.flowRunId,
        });
      }
    }

    this.logger.warn(`Startup reconciler: reconciled ${reconciledCount} run(s) → FAILED`);
    return { reconciledCount };
  }

  /**
   * Exposed for testing. Queries QUEUED runs older than the threshold and
   * attempts to re-enqueue each one. If the queue is reachable, the run stays
   * QUEUED (re-enqueued); if queue.add throws, the run is marked FAILED.
   *
   * Root cause: `RunsEnqueueService.enqueue` commits the FlowRun row as
   * QUEUED inside a transaction, then calls `queue.add` post-commit. If
   * `queue.add` throws (Redis outage, restart race), the row is stuck QUEUED
   * forever with no rescue. This sweep re-enqueues them.
   *
   * Mirror of `reconcileStaleRunningRuns` — read-replica discovery, org-scoped
   * + status-guarded UPDATE, event emit on FAILED transition, `.comment`
   * cross-org annotation so `installMissingOrgFilterGuard` doesn't trip.
   *
   * `failUnreachable: false` (the periodic sweep) leaves a run QUEUED when its
   * queue cannot be reached: the next tick tries again, so failing every waiting
   * run over a short Redis outage would destroy work that is about to recover.
   */
  async reconcileStaleQueuedRuns({ failUnreachable = true }: { failUnreachable?: boolean } = {}): Promise<{ reEnqueuedCount: number; failedCount: number }> {
    const threshold = new Date(Date.now() - STALE_QUEUED_THRESHOLD_MS);

    const staleRuns = await this.runsReadRepo
      .createQueryBuilder('run')
      .comment('@cross-org: system reconciler re-enqueues or fails stale QUEUED runs across all orgs')
      .select(['run.flowRunId', 'run.flowId', 'run.organizationId', 'run.actorUserId', 'run.priorityTier', 'run.enqueueNonce'])
      .where('run.status = :status', { status: RunStatusENUM.QUEUED })
      .andWhere('run."enqueuedAt" < :threshold', { threshold })
      // agent-dispatched QUEUED runs are owned by agentDispatcher.sweep, not BullMQ.
      .andWhere('run."executionTargetAgentId" IS NULL')
      .getMany();

    if (staleRuns.length === 0) {
      this.logger.debug('Reconciler (QUEUED): no stale QUEUED runs found');
      return { reEnqueuedCount: 0, failedCount: 0 };
    }

    this.logger.warn(`Reconciler (QUEUED): found ${staleRuns.length} stale QUEUED run(s)`, {
      flowRunIds: staleRuns.map((r) => r.flowRunId),
    });

    let reEnqueuedCount = 0;
    let failedCount = 0;

    for (const run of staleRuns) {
      try {
        const queue = this.queueForTier(run.priorityTier);
        await queue.add('run', { flowRunId: run.flowRunId, enqueueNonce: run.enqueueNonce }, { ...JOB_OPTS, jobId: run.flowRunId });
        reEnqueuedCount++;
        this.logger.warn(`Reconciler (QUEUED): re-enqueued stale run ${run.flowRunId}`, {
          flowRunId: run.flowRunId,
          org_id: run.organizationId,
        });
      } catch (enqueueErr) {
        if (!failUnreachable) {
          this.logger.warn(`Reconciler (QUEUED): could not re-enqueue run ${run.flowRunId}; leaving it QUEUED for the next sweep: ${(enqueueErr as Error).message}`, { flowRunId: run.flowRunId, org_id: run.organizationId });
          continue;
        }
        // Queue unreachable — mark FAILED so the run doesn't stay stuck forever.
        // Guard with status=QUEUED so we never clobber a row advanced by a worker.
        const res = await this.runsRepo.update(
          { flowRunId: run.flowRunId, organizationId: run.organizationId, status: RunStatusENUM.QUEUED },
          {
            status: RunStatusENUM.FAILED,
            finishedAt: new Date(),
            error: { type: PLATFORM_INCIDENT_RUN_ERROR.ENQUEUE_FAILED, message: 'svc boot-time reconciler: queue add failed; run marked FAILED' },
          },
        );
        if (res.affected && res.affected > 0) {
          failedCount++;
          this.events.emit('run.failed', {
            flowRunId: run.flowRunId,
            flowId: run.flowId,
            organizationId: run.organizationId,
            status: RunStatusENUM.FAILED,
            actorUserId: run.actorUserId ?? null,
          });
          this.logger.warn(`Reconciler (QUEUED): run ${run.flowRunId} → FAILED (queue add failed: ${(enqueueErr as Error).message})`, {
            flowRunId: run.flowRunId,
            org_id: run.organizationId,
          });
        }
      }
    }

    this.logger.warn(`Reconciler (QUEUED): re-enqueued=${reEnqueuedCount} failed=${failedCount}`);
    return { reEnqueuedCount, failedCount };
  }

  private queueForTier(tier: RunPriorityTierENUM): Queue {
    switch (tier) {
      case RunPriorityTierENUM.HIGH:
        return this.highQueue;
      case RunPriorityTierENUM.LOW:
        return this.lowQueue;
      case RunPriorityTierENUM.DEFAULT:
      default:
        return this.defaultQueue;
    }
  }
}
