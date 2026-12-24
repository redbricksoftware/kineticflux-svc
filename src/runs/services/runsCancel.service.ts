import { InjectQueue } from '@nestjs/bullmq';
import { ConflictException, ForbiddenException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RUN_QUEUE_BY_TIER, RunPriorityTierENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import { Queue } from 'bullmq';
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
 * Bound on each BullMQ command of a cancel. BullMQ's connection has no
 * `commandTimeout` (its blocking reads forbid one), so with Redis down a command
 * waits for the reconnect instead of failing.
 *
 * A command that ran out of time may still take effect then, and that is harmless:
 * a late publish stops the run the user asked to stop, and a late removal takes the
 * job of a run that is CANCELLED, or whose job the QUEUED sweep of
 * RunsReconcilerService puts back.
 */
const QUEUE_COMMAND_TIMEOUT_MS = 1_000;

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
    @InjectQueue(RUN_QUEUE_BY_TIER.DEFAULT) private readonly defaultQueue: Queue,
    @InjectQueue(RUN_QUEUE_BY_TIER.HIGH) private readonly highQueue: Queue,
    @InjectQueue(RUN_QUEUE_BY_TIER.LOW) private readonly lowQueue: Queue,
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
    // publish + queue.remove, and return an inaccurate status to the caller.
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
      else await withDeadline(this.tellWorker(run, actorUserId), QUEUE_COMMAND_TIMEOUT_MS, 'cancel request');
    } catch (err) {
      tellError = err as Error;
      this.log.error(`failed to pass on the cancel request for run=${flowRunId}: ${tellError.message}`);
    }

    // Cover the QUEUED case: drop the job from BullMQ. Job id == flowRunId by
    // convention (set in RunsEnqueueService). remove() is a no-op for jobs
    // that don't exist or are already active. An agent run never has a job.
    if (!onAgent) await this.removeJob(flowRunId);

    let nextStatus: RunStatusENUM;
    let transitioned = false;
    // Whatever we read above: a RUNNING run goes back to QUEUED when its attempt
    // failed and is repeated. The worker looks for our message a last time after
    // that, so it is only safe to look here after the message was sent. The job of
    // the next attempt stays, and the worker drops it because the row is terminal.
    //
    // Guard on status=QUEUED so we never clobber a row the worker advanced to
    // RUNNING between our read and this write (H2 TOCTOU). affected===0 means the
    // run is RUNNING (or already terminal). Don't write, don't emit — the worker
    // + terminal bridge own the outcome.
    const res = await this.runsRepo.update({ flowRunId, organizationId, status: RunStatusENUM.QUEUED }, { status: RunStatusENUM.CANCELLED, finishedAt: new Date() });
    if (res.affected && res.affected > 0) {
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
   * another server: their jobs go, and the platform learns of the end of each. Which runs
   * these are is in the database only, so nothing is lost when a server stops. Nothing
   * here is needed for the runs not to start: a worker drops the job of a cancelled run.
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
      await Promise.all(batch.map((run) => (run.agentId ? this.tellServers(run.agentId, run.flowRunId) : this.removeJob(run.flowRunId))));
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

  private async removeJob(flowRunId: string): Promise<void> {
    await Promise.all(
      [this.defaultQueue, this.highQueue, this.lowQueue].map(async (queue) => {
        try {
          await withDeadline(queue.remove(flowRunId), QUEUE_COMMAND_TIMEOUT_MS, 'job removal');
        } catch (err) {
          this.log.warn(`failed to remove job ${flowRunId} from queue ${queue.name}: ${(err as Error).message}`);
        }
      }),
    );
  }

  /** Both are needed for certainty, and one is better than none: a failure is thrown at the end. */
  private async tellWorker(run: FlowRun, actorUserId: string): Promise<void> {
    const recorded = await requestRunCancel(this.sharedRedis, run.flowRunId, actorUserId).then(
      () => null,
      (err: Error) => err,
    );
    await this.publishCancel(run);
    if (recorded) throw recorded;
  }

  /**
   * Publish on the queue that owns the run's priority tier so the correct Redis
   * connection receives the message (future-proofs per-tier Redis splits; today
   * all tiers share one instance but the semantics are correct either way).
   */
  private async publishCancel(run: FlowRun): Promise<void> {
    // the client of BullMQ's backend resolves to bullmq's own IRedisClient,
    // not the ioredis Redis it is at runtime, so a plain `: Redis`
    // annotation fails to compile (IRedisClient is the narrower type).
    // Assert through unknown so `.publish` is typed (not unsafe-call).
    const deadline = Date.now() + QUEUE_COMMAND_TIMEOUT_MS;
    const client = (await this.queueForTier(run.priorityTier).getBackend().client) as unknown as Redis;
    if (Date.now() >= deadline) return; // reported as failed already
    await client.publish(`run:${run.flowRunId}:cancel`, '1');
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
