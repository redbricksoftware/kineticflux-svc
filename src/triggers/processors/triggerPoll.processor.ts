import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { Job } from 'bullmq';
import { TRIGGER_POLL_QUEUE, TriggerPollScheduler, type PollJobData } from '../services/triggerPollScheduler.service.js';
import { workerCloseable } from '../../shared/bullmqShutdownGuard.js';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';

/**
 * Polls one pod runs at the same time. A long poll on an empty queue takes up to
 * 20 s, so at BullMQ's default of 1 a few idle triggers delay everyone else's
 * (runner-110-02).
 */
const POLL_CONCURRENCY = posIntEnv(process.env.TRIGGER_POLL_CONCURRENCY, 10);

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
@Processor(TRIGGER_POLL_QUEUE, { concurrency: POLL_CONCURRENCY })
@Injectable()
export class TriggerPollProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(TriggerPollProcessor.name);

  constructor(
    private readonly scheduler: TriggerPollScheduler,
    private readonly shutdownCoordinator: ShutdownCoordinator,
  ) {
    super();
  }

  // SHUTDOWN-DRAIN-HANG: see bullmqShutdownGuard.ts. Not onModuleInit —
  // `this.worker` does not exist until @nestjs/bullmq's own onModuleInit has run.
  onApplicationBootstrap(): void {
    this.shutdownCoordinator.register(workerCloseable(this.worker, TRIGGER_POLL_QUEUE));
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
