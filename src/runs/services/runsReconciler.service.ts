import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Redis } from 'ioredis';
import { FlowRun, FlowRunVertexResult, RunStatusENUM, VertexResultStatusENUM, type VertexErrorPayload } from '@kineticflux/shared-dto';
import { RunsCancelService } from './runsCancel.service.js';
import { cancelWaitingRunsOfDeletedFlows } from './runsOfDeletedFlows.js';
import { prepareWaitingRuns } from './prepareWaitingRuns.js';
import { stepKey } from './preparedRun.js';
import { wakeWorkers } from './wakeWorkers.js';
import { MANIFEST_BY_ID } from '../../flows/liveGraph.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';

/** Longer than a sweep takes, shorter than the interval between sweeps. */
const QUEUED_SWEEP_LOCK = { key: 'cron:runs-queued-sweep', ttlMs: 4 * 60 * 1000 } as const;

/** One pass over the waiting runs takes at most this long. The next one goes on from there. */
const PREPARE_FOR_MS = 40_000;
/**
 * For servers with the same catalog only: during a release those of the new version must not be kept from it by those of the
 * old one, which leave alone what they do not know.
 */
const PREPARE_LOCK = {
  key: `cron:runs-prepare-waiting:${createHash('sha256')
    .update([...MANIFEST_BY_ID.values()].map(({ componentId, version }) => stepKey({ componentId, version })).join())
    .digest('hex')
    .slice(0, 16)}`,
  ttlMs: 55_000,
} as const;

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

const INTERRUPTED_VERTEX = {
  status: VertexResultStatusENUM.CANCELLED,
  error: WORKER_INTERRUPTED_VERTEX_ERROR,
  // Function form → raw SQL: never overwrite an existing finishedAt, and
  // never touch the GENERATED durationMs (Postgres recomputes it).
  finishedAt: () => 'COALESCE("finishedAt", NOW())',
  updatedAt: () => 'NOW()',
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
 * Cancels the waiting runs of deleted flows and prepares the waiting ones again whose components have got a new version, at
 * boot and on a timer, and closes the steps that lost workers left open.
 *
 * It does not start runs again that nobody took: a waiting run cannot lose its place, for the row itself is the place.
 *
 * It does not end RUNNING runs. For a run of the cloud that is the runner's reaper alone:
 * it knows whether the run may be repeated, and it writes only to the attempt it has seen
 * (svc-920-02). ReaperProbe shows when none is running. The run of an on-prem agent ends
 * through AgentDispatcherService.
 */
@Injectable()
export class RunsReconcilerService implements OnApplicationBootstrap {
  private readonly logger = new Logger(RunsReconcilerService.name);
  /** The pass that is under way. */
  private preparing: Promise<void> | null = null;
  private prepareUntil = 0;

  constructor(
    @InjectRepository(FlowRun) private readonly runsRepo: Repository<FlowRun>,
    @InjectRepository(FlowRunVertexResult) private readonly vertexResultsRepo: Repository<FlowRunVertexResult>,
    private readonly leaderLock: RedisLeaderLockService,
    private readonly runsCancel: RunsCancelService,
    @Inject(SHARED_REDIS_CLIENT) private readonly redis: Redis,
    shutdown: ShutdownCoordinator,
  ) {
    shutdown.register({
      label: 'preparation of waiting runs',
      phase: 'consumer',
      close: async () => {
        this.prepareUntil = 0;
        await this.preparing;
      },
      force: () => undefined, // each run is changed by one statement, or not at all
    });
  }

  async onApplicationBootstrap(): Promise<void> {
    // So that a release leaves no run waiting. Not awaited: the HTTP port opens after this method, and there may be many.
    void this.prepareWaiting();
    try {
      await this.cancelRunsOfDeletedFlows();
    } catch (err) {
      this.logger.error('Startup reconciler (QUEUED) failed — svc continuing, the next sweep does it', { err });
    }
    try {
      await this.reconcileOrphanedVertexRows();
    } catch (err) {
      this.logger.error('Startup reconciler (vertex) failed — svc continuing without vertex reconciliation', { err });
    }
  }

  /**
   * Prepares waiting runs again after a new version of a component, see `prepareWaitingRuns`. Every minute, and not only at
   * boot: servers of the old version may still write runs while the new ones start. Does not throw.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  prepareWaiting(): Promise<void> {
    this.preparing ??= this.prepareOnce().finally(() => (this.preparing = null));
    return this.preparing;
  }

  private async prepareOnce(): Promise<void> {
    this.prepareUntil = Date.now() + PREPARE_FOR_MS;
    // The lock only spares work: two servers at once do no harm. So without Redis it goes on all the same.
    const won = await this.leaderLock.acquire(PREPARE_LOCK.key, PREPARE_LOCK.ttlMs).catch(() => true);
    if (!won) return;
    try {
      const { prepared, tiers } = await prepareWaitingRuns(this.runsRepo.manager, () => this.prepareUntil);
      if (prepared > 0) {
        this.logger.log(`Prepared ${prepared} waiting run(s) again for the live versions of their components`);
        wakeWorkers(this.redis, tiers);
      }
    } catch (err) {
      this.logger.error('Waiting runs could not be prepared again — the next pass goes on', { err });
    } finally {
      await this.leaderLock.release(PREPARE_LOCK.key).catch(() => undefined);
    }
  }

  /** The waiting runs of deleted flows again, on a timer: some become QUEUED only after the deletion. */
  @Cron(CronExpression.EVERY_5_MINUTES)
  async sweepRunsOfDeletedFlows(): Promise<void> {
    const won = await this.leaderLock.acquire(QUEUED_SWEEP_LOCK.key, QUEUED_SWEEP_LOCK.ttlMs).catch(() => false);
    if (!won) return;
    try {
      await this.cancelRunsOfDeletedFlows();
    } catch (err) {
      this.logger.error('Periodic QUEUED sweep failed — retrying at the next tick', { err });
    } finally {
      await this.leaderLock.release(QUEUED_SWEEP_LOCK.key).catch(() => undefined);
    }
    // Not at boot: it can take minutes, and the event listeners are not all registered yet.
    await this.runsCancel.announceCancelled();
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
      const result = await this.vertexResultsRepo.createQueryBuilder().update(FlowRunVertexResult).set(INTERRUPTED_VERTEX).where(ORPHANED_VERTEX_ID_SUBQUERY, { limit: VERTEX_SWEEP_BATCH_SIZE }).comment(VERTEX_SWEEP_CROSS_ORG_COMMENT).execute();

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
   * Closes the steps that a lost worker left open, as soon as the reaper has ended its
   * run. The sweep above would do it only at the next boot.
   */
  async cancelOpenVertexRows(organizationId: string, flowRunId: string): Promise<void> {
    await this.vertexResultsRepo.createQueryBuilder().update(FlowRunVertexResult).set(INTERRUPTED_VERTEX).where({ organizationId, flowRunId, status: VertexResultStatusENUM.BUILDING }).execute();
  }

  /** Exposed for testing. Cancels the waiting runs of deleted flows, whatever their age. */
  async cancelRunsOfDeletedFlows(): Promise<{ cancelledCount: number }> {
    const cancelled = await cancelWaitingRunsOfDeletedFlows(this.runsRepo.manager);
    if (cancelled.length > 0) {
      this.logger.log(`Reconciler (QUEUED): cancelled ${cancelled.length} waiting run(s) of deleted flows`, { flowRunIds: cancelled.slice(0, 100).map((r) => r.flowRunId) });
    }
    return { cancelledCount: cancelled.length };
  }
}
