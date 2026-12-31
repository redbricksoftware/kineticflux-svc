import { ConflictException, ForbiddenException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import type { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { requestRunCancel } from '../../shared/runCancelRequest.js';
import { withDeadline } from '../../shared/withDeadline.js';
import { announceAgentChange } from '../../agents/agentChanges.js';
import { announced, claimAnnouncements, unclaim, type CancelledRun } from './runsOfDeletedFlows.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';

const TERMINAL_STATUSES: ReadonlySet<RunStatusENUM> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);

/**
 * Bound on telling the worker. A command that ran out of time may still take effect then, and that is harmless: a late
 * publish stops the run the user asked to stop.
 */
const TELL_TIMEOUT_MS = 1_000;

const ANNOUNCE_BATCH = 20;
/** Each event costs several database writes, and a pod has 10 connections by default. */
const EVENTS_AT_ONCE = 5;
const LISTENERS_TIMEOUT_MS = 30_000;

const cancelledEvent = ({ organizationId, flowId, flowName, flowRunId }: CancelledRun, actorUserId: string | null) => ({ organizationId, flowId, flowName, flowRunId, errorType: null, errorMessage: null, actorUserId });

@Injectable()
export class RunsCancelService {
  private readonly log = new Logger(RunsCancelService.name);
  private announcing: Promise<void> = Promise.resolve();
  private stopping = false;

  constructor(
    @InjectRepository(FlowRun) private readonly runsRepo: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly runsReadRepo: Repository<FlowRun>,
    private readonly events: KFEventEmitterV2,
    @Inject(SHARED_REDIS_CLIENT) private readonly sharedRedis: Redis,
    shutdown: ShutdownCoordinator,
  ) {
    shutdown.register({
      label: 'run.cancelled of deleted flows',
      phase: 'consumer',
      close: () => {
        this.stopping = true;
        return this.announcing;
      },
      force: () => undefined, // what is not told has a row in the database
    });
  }

  async cancel(organizationId: string, flowRunId: string, actorUserId: string): Promise<{ flowRunId: string; status: RunStatusENUM }> {
    // svc-32-F4: use the PRIMARY (writer) repo for the cancel status read.
    // The previous read-replica read widened the replication-lag window: a run
    // that was already terminal on the writer but still QUEUED on the replica
    // would pass the terminal-guard check, trigger a spurious cancel-channel
    // publish, and return an inaccurate status to the caller.
    // The guarded write (status=QUEUED predicate) still prevents clobbers, but
    // reading from the writer ensures the cancel decision is made against
    // authoritative state.
    //
    // Merge "cross-org" and "missing" into a single 403 so we don't leak run
    // existence to a user without FLOW_EXECUTE in the run's actual org.
    const run = await this.runsRepo.findOne({ where: { flowRunId, organizationId }, relations: { flow: true } });
    if (!run) throw new ForbiddenException('flow run not found in org');

    if (TERMINAL_STATUSES.has(run.status)) {
      throw new ConflictException({
        code: 'RUN_NOT_CANCELLABLE',
        message: `Run ${flowRunId} is in terminal state ${run.status} and cannot be cancelled.`,
      });
    }

    // Tell whoever executes the run, before the QUEUED compare-and-swap below, so
    // that an executor which claims the run first still learns of it.
    //  - An on-prem agent reads this record on its next heartbeat. One older than
    //    2026-12 does not act on it. (svc-003-04)
    //  - A cloud worker subscribes to the run's channel, then reads the record, and
    //    aborts on either. So the record comes first: a worker that subscribes after
    //    the publish finds it. If the pod is already dead, the run stays RUNNING until
    //    the reaper ends or requeues it; the worker that takes it then finds the record.
    const onAgent = !!run.executionTargetAgentId;
    let tellError: Error | null = null;
    try {
      if (onAgent) await requestRunCancel(this.sharedRedis, flowRunId, actorUserId);
      else await withDeadline(this.tellWorker(run, actorUserId), TELL_TIMEOUT_MS, 'cancel request');
    } catch (err) {
      tellError = err as Error;
      this.log.error(`failed to pass on the cancel request for run=${flowRunId}: ${tellError.message}`);
    }

    let nextStatus: RunStatusENUM;
    let transitioned = false;
    // Whatever we read above: a RUNNING run goes back to QUEUED when its attempt failed and is repeated. So one statement
    // decides, for the row as it is now. Waiting: it is over. Running: the request is noted in the row, and the attempt that
    // has it cannot put it back any more (`runner_v1.reset_for_retry`, `give_back_run`), but has to end it. The claim of a
    // worker takes the same row, so it comes before or after this, and never in between.
    //
    // It never touches a row that is over, and does not write the end of one that runs (H2 TOCTOU): then the worker + terminal
    // bridge own the outcome. An agent hears of it from the record, and has no such note.
    const rows = await this.runsRepo.query<Array<{ status: RunStatusENUM }>>(
      `WITH asked AS (
         UPDATE "flow_runs" r
            SET "status" = CASE WHEN r."status" = 'QUEUED' THEN 'CANCELLED'::run_status_enum ELSE r."status" END,
                "finishedAt" = CASE WHEN r."status" = 'QUEUED' THEN now() END,
                "cancelRequestedAt" = CASE WHEN r."status" = 'RUNNING' THEN COALESCE(r."cancelRequestedAt", now()) END,
                "updatedDate" = now()
          WHERE r."flowRunId" = $1 AND r."organizationId" = $2 AND (r."status" = 'QUEUED' OR (r."status" = 'RUNNING' AND r."executionTargetAgentId" IS NULL))
         RETURNING r."status")
       SELECT "status" FROM asked`,
      [flowRunId, organizationId],
    );
    if (rows[0]?.status === RunStatusENUM.CANCELLED) {
      nextStatus = RunStatusENUM.CANCELLED;
      transitioned = true;
    } else {
      nextStatus = RunStatusENUM.RUNNING;
    }
    // For RUNNING the worker writes CANCELLED on observing the abort, and an
    // agent reports it after its next heartbeat.
    if (tellError && !transitioned) {
      throw new ServiceUnavailableException('The cancel request could not be delivered. Try again.');
    }

    // Only emit run.cancelled when THIS service performed the QUEUED→CANCELLED
    // transition. For the RUNNING path (and the lost-race path above) the
    // terminal-event bridge emits the terminal event when the worker finishes —
    // emitting here too would double-emit (M12).
    if (transitioned) {
      if (run.executionTargetAgentId) await this.tellServers(run.executionTargetAgentId, flowRunId);
      await this.events.sendMessage('run.cancelled', cancelledEvent({ organizationId, flowId: run.flowId, flowName: run.flow?.name ?? null, flowRunId }, actorUserId));
    }

    return { flowRunId, status: nextStatus };
  }

  /**
   * What follows when `cancelWaitingRunsOfDeletedFlows` has cancelled runs, here or on
   * another server: the platform learns of the end of each. Which runs these are is in the
   * database only, so nothing is lost when a server stops. Nothing here is needed for the
   * runs not to start: a cancelled run waits no more.
   *
   * A flow can have thousands of them. So this goes in small batches, one after the other,
   * and waits for the listeners of each (svc-929-02). Does not throw: what fails is left
   * to the next sweep.
   */
  announceCancelled(): Promise<void> {
    this.announcing = this.announcing.then(() => this.announceAll()).catch((err: Error) => this.log.warn(`run.cancelled of deleted flows: the rest is left to the next sweep: ${err.message}`));
    return this.announcing;
  }

  private async announceAll(): Promise<void> {
    const em = this.runsRepo.manager;
    while (!this.stopping) {
      const batch = await claimAnnouncements(em, ANNOUNCE_BATCH);
      if (batch.length === 0) return;
      await Promise.all(batch.flatMap((run) => (run.agentId ? [this.tellServers(run.agentId, run.flowRunId)] : [])));
      while (batch.length > 0 && !this.stopping) {
        const group = batch.splice(0, EVENTS_AT_ONCE);
        await Promise.all(
          group.map((run) => withDeadline(this.events.sendAndWait('run.cancelled', cancelledEvent(run, null)), LISTENERS_TIMEOUT_MS, 'listeners of run.cancelled').catch((err: Error) => this.log.warn(`run.cancelled of ${run.flowRunId}: ${err.message}`))),
        );
        await announced(em, group);
      }
      if (batch.length > 0) await unclaim(em, batch);
    }
  }

  /** The run may have been sent to the agent already: the server with its connection has the slot free then. */
  private tellServers(agentId: string, flowRunId: string): Promise<void> {
    return announceAgentChange(this.runsRepo.manager.connection, { kind: 'run_ended', agentId, flowRunId });
  }

  /** Both are needed for certainty, and one is better than none: a failure is thrown at the end. */
  private async tellWorker(run: FlowRun, actorUserId: string): Promise<void> {
    const recorded = await requestRunCancel(this.sharedRedis, run.flowRunId, actorUserId).then(
      () => null,
      (err: Error) => err,
    );
    await this.sharedRedis.publish(`run:${run.flowRunId}:cancel`, '1');
    if (recorded) throw recorded;
  }
}
