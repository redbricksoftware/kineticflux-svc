import { InjectQueue } from '@nestjs/bullmq';
import { ConflictException, ForbiddenException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RunPriorityTierENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import { Queue } from 'bullmq';
import type { Redis } from 'ioredis';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { requestRunCancel } from '../../shared/runCancelRequest.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';

const TERMINAL_STATUSES: ReadonlySet<RunStatusENUM> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);

@Injectable()
export class RunsCancelService {
  private readonly log = new Logger(RunsCancelService.name);

  constructor(
    @InjectRepository(FlowRun) private readonly runsRepo: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly runsReadRepo: Repository<FlowRun>,
    @InjectQueue('runs-default') private readonly defaultQueue: Queue,
    @InjectQueue('runs-high') private readonly highQueue: Queue,
    @InjectQueue('runs-low') private readonly lowQueue: Queue,
    private readonly events: KFEventEmitterV2,
    @Inject(SHARED_REDIS_CLIENT) private readonly sharedRedis: Redis,
  ) {}

  async cancel(organizationId: string, flowRunId: string): Promise<{ flowRunId: string; status: RunStatusENUM }> {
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

    const previousStatus = run.status;

    // An on-prem agent hears of the cancel on its next heartbeat, from this
    // record, not from the channel below. It is written before the QUEUED
    // compare-and-swap so that an agent which claims the run first still learns
    // of it. An agent older than 2026-12 does not act on it. (svc-003-04)
    const onAgent = !!run.executionTargetAgentId;
    let recordError: Error | null = null;
    if (onAgent) {
      try {
        await requestRunCancel(this.sharedRedis, flowRunId);
      } catch (err) {
        recordError = err as Error;
        this.log.error(`failed to record the cancel request for agent run=${flowRunId}: ${recordError.message}`);
      }
    }

    // Cover the RUNNING case: worker subscribes to this channel and aborts.
    // If the worker pod is already dead the publish is a no-op and the run
    // stays RUNNING until the startup reconciler (RunsReconcilerService.
    // reconcileStaleRunningRuns) flips it to FAILED after the heartbeat
    // threshold (~5 min). The run therefore appears RUNNING for up to 5 min
    // after a dead-worker cancel request — this is a known/accepted window.
    // A richer fix (record `cancelRequestedAt` + resolve to CANCELLED in the
    // reconciler) is deferred to a future spec because the user-visible impact
    // is minimal (the row goes FAILED not CANCELLED after at most 5 min).
    // Publish on the queue that owns the run's priority tier so the correct
    // Redis connection receives the message (future-proofs per-tier Redis
    // splits; today all tiers share one instance but the semantics are
    // correct either way).
    try {
      // bullmq's Queue.client getter resolves to bullmq's own IRedisClient,
      // not the ioredis Redis it is at runtime, so a plain `: Redis`
      // annotation fails to compile (IRedisClient is the narrower type).
      // Assert through unknown so `.publish` is typed (not unsafe-call).
      const client = (await this.queueForTier(run.priorityTier).client) as unknown as Redis;
      await client.publish(`run:${flowRunId}:cancel`, '1');
    } catch (err) {
      this.log.warn(`failed to publish cancel for run=${flowRunId}: ${(err as Error).message}`);
    }

    // Cover the QUEUED case: drop the job from BullMQ. Job id == flowRunId by
    // convention (set in RunsEnqueueService). remove() is a no-op for jobs
    // that don't exist or are already active.
    for (const queue of [this.defaultQueue, this.highQueue, this.lowQueue]) {
      try {
        await queue.remove(flowRunId);
      } catch (err) {
        this.log.warn(`failed to remove job ${flowRunId} from queue ${queue.name}: ${(err as Error).message}`);
      }
    }

    let nextStatus = previousStatus;
    let transitioned = false;
    // An agent run can go back to QUEUED for a retry while we are here.
    if (previousStatus === RunStatusENUM.QUEUED || onAgent) {
      // Worker hasn't picked it up — write the terminal state ourselves, but
      // guard on status=QUEUED so we never clobber a row the worker advanced to
      // RUNNING between our read and this write (H2 TOCTOU). affected===0 means
      // the worker won the race and now owns the terminal outcome.
      const res = await this.runsRepo.update({ flowRunId, organizationId, status: RunStatusENUM.QUEUED }, { status: RunStatusENUM.CANCELLED, finishedAt: new Date() });
      if (res.affected && res.affected > 0) {
        nextStatus = RunStatusENUM.CANCELLED;
        transitioned = true;
      } else {
        // Lost the race: the run is RUNNING (or already terminal). Don't write,
        // don't emit — the worker + terminal bridge own the outcome.
        nextStatus = RunStatusENUM.RUNNING;
      }
    }
    // For RUNNING the worker writes CANCELLED on observing the abort, and an
    // agent reports it after its next heartbeat.
    if (recordError && !transitioned) {
      throw new ServiceUnavailableException('The cancel request could not be recorded. Try again.');
    }

    // Only emit run.cancelled when THIS service performed the QUEUED→CANCELLED
    // transition. For the RUNNING path (and the lost-race path above) the
    // terminal-event bridge emits the terminal event when the worker finishes —
    // emitting here too would double-emit (M12).
    if (transitioned) {
      await this.events.sendMessage('run.cancelled', {
        organizationId,
        flowId: run.flowId,
        flowName: run.flow?.name ?? null,
        flowRunId,
        errorType: null,
        errorMessage: null,
      });
    }

    return { flowRunId, status: nextStatus };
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
