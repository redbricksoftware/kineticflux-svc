import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { Queue } from 'bullmq';
import { FlowRun, RunStatusENUM, RunPriorityTierENUM } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { JOB_OPTS } from './runsEnqueue.service.js';

/**
 * How long a RUNNING run must be heartbeat-silent before we consider it
 * orphaned. Matches the heartbeat interval the runner worker uses (default
 * 30 s) with a 10× safety factor — 5 minutes means a pod had ample time to
 * emit at least 10 heartbeats and didn't, so it's gone.
 */
const STALE_RUNNING_THRESHOLD_MS = parseInt(process.env.RUNS_RECONCILER_STALE_MS ?? String(5 * 60 * 1000), 10);

/**
 * How long a QUEUED run must sit without a worker picking it up before we
 * treat it as stuck and attempt re-enqueue or fail. Default 10 minutes —
 * enqueue → first-dequeue latency under normal load is < 1s; 10 min is
 * generous even under a depleted worker pool. Override via
 * `RUNS_RECONCILER_QUEUED_MS`.
 */
const STALE_QUEUED_THRESHOLD_MS = parseInt(process.env.RUNS_RECONCILER_QUEUED_MS ?? String(10 * 60 * 1000), 10);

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
    private readonly events: KFEventEmitterV2,
    @InjectQueue('runs-default') private readonly defaultQueue: Queue,
    @InjectQueue('runs-high') private readonly highQueue: Queue,
    @InjectQueue('runs-low') private readonly lowQueue: Queue,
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
          error: { type: 'svc_restart', message: 'svc pod restarted while run was active; run marked FAILED by boot-time reconciler' },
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
   */
  async reconcileStaleQueuedRuns(): Promise<{ reEnqueuedCount: number; failedCount: number }> {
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
      this.logger.log('Startup reconciler (QUEUED): no stale QUEUED runs found');
      return { reEnqueuedCount: 0, failedCount: 0 };
    }

    this.logger.warn(`Startup reconciler (QUEUED): found ${staleRuns.length} stale QUEUED run(s)`, {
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
        // Queue unreachable — mark FAILED so the run doesn't stay stuck forever.
        // Guard with status=QUEUED so we never clobber a row advanced by a worker.
        const res = await this.runsRepo.update(
          { flowRunId: run.flowRunId, organizationId: run.organizationId, status: RunStatusENUM.QUEUED },
          {
            status: RunStatusENUM.FAILED,
            finishedAt: new Date(),
            error: { type: 'enqueue_failed', message: 'svc boot-time reconciler: queue add failed; run marked FAILED' },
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

    this.logger.warn(`Startup reconciler (QUEUED): re-enqueued=${reEnqueuedCount} failed=${failedCount}`);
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
