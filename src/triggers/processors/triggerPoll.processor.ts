import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Job } from 'bullmq';
import { TRIGGER_POLL_QUEUE, TriggerPollScheduler, type PollJobData } from '../services/triggerPollScheduler.service.js';
import { forceCloseWorker } from '../../shared/bullmqShutdownGuard.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';

/**
 * BullMQ processor for the `trigger-poll` queue.
 *
 * Each job encapsulates a single POLLING trigger's execution cycle:
 * resolve credentials → call vendor poll function → enqueue flow runs → advance cursor.
 *
 * Failures are logged but NOT re-thrown to BullMQ — a transient poll failure
 * (rate limit, temporary API outage) should not stall the queue and cause
 * exponential backoff. The trigger will fire again on its next repeatable interval.
 */
@Processor(TRIGGER_POLL_QUEUE)
@Injectable()
export class TriggerPollProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(TriggerPollProcessor.name);

  constructor(
    private readonly scheduler: TriggerPollScheduler,
    private readonly shutdownCoordinator: ShutdownCoordinator,
  ) {
    super();
  }

  // SHUTDOWN-DRAIN-HANG: registers this worker with the shared shutdown
  // coordinator instead of closing it directly — see shutdownCoordinator.ts
  // for why (per-module bounds serialize; one shared bound doesn't) and
  // bullmqShutdownGuard.ts for what forceCloseWorker actually does. Runs in
  // onApplicationBootstrap (not onModuleInit) because `this.worker` is not set
  // until @nestjs/bullmq's own onModuleInit registration completes, and Nest
  // runs onApplicationBootstrap strictly after every module's onModuleInit.
  onApplicationBootstrap(): void {
    this.shutdownCoordinator.register({ label: `worker:${TRIGGER_POLL_QUEUE}`, close: () => forceCloseWorker(this.worker, TRIGGER_POLL_QUEUE) });
  }

  async process(job: Job<PollJobData>): Promise<void> {
    const { triggerId, organizationId } = job.data;
    try {
      await this.scheduler.executePoll(triggerId, organizationId);
    } catch (err) {
      // Do not re-throw: transient poll failures should not retry via BullMQ.
      // The next repeatable firing will attempt again.
      this.logger.error('Unhandled error in poll job execution', { err, triggerId, organizationId, jobId: job.id });
    }
  }
}
