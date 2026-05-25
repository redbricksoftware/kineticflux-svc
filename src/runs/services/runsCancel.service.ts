import { InjectQueue } from '@nestjs/bullmq';
import { ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { Queue } from 'bullmq';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service';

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
  ) {}

  async cancel(organizationId: string, flowRunId: string): Promise<{ flowRunId: string; status: RunStatusENUM }> {
    // Merge "cross-org" and "missing" into a single 403 so we don't leak run
    // existence to a user without FLOW_EXECUTE in the run's actual org.
    const run = await this.runsReadRepo.findOne({ where: { flowRunId, organizationId }, relations: { flow: true } });
    if (!run) throw new ForbiddenException('flow run not found in org');

    if (TERMINAL_STATUSES.has(run.status)) {
      throw new ConflictException({
        code: 'RUN_NOT_CANCELLABLE',
        message: `Run ${flowRunId} is in terminal state ${run.status} and cannot be cancelled.`,
      });
    }

    const previousStatus = run.status;

    // Cover the RUNNING case: worker subscribes to this channel and aborts.
    try {
      const client = await this.defaultQueue.client;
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
    if (previousStatus === RunStatusENUM.QUEUED) {
      // Worker hasn't picked it up — write the terminal state ourselves.
      await this.runsRepo.update({ flowRunId, organizationId }, { status: RunStatusENUM.CANCELLED, finishedAt: new Date() });
      nextStatus = RunStatusENUM.CANCELLED;
    }
    // For RUNNING the worker writes CANCELLED on observing the abort.

    await this.events.sendMessage('run.cancelled', {
      organizationId,
      flowId: run.flowId,
      flowName: run.flow?.name ?? null,
      flowRunId,
      errorType: null,
      errorMessage: null,
    });

    return { flowRunId, status: nextStatus };
  }
}
