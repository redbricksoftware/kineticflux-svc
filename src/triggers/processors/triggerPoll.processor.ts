import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { TRIGGER_POLL_QUEUE, TriggerPollScheduler, type PollJobData } from '../services/triggerPollScheduler.service.js';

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
export class TriggerPollProcessor extends WorkerHost {
  private readonly logger = new Logger(TriggerPollProcessor.name);

  constructor(private readonly scheduler: TriggerPollScheduler) {
    super();
  }

  async process(job: Job<PollJobData>): Promise<void> {
    const { triggerId, organizationId } = job.data;
    try {
      await this.scheduler.executePoll(triggerId, organizationId);
    } catch (err) {
      // Do not re-throw: transient poll failures should not retry via BullMQ.
      // The next repeatable firing will attempt again.
      this.logger.error(
        { err, triggerId, organizationId, jobId: job.id },
        'Unhandled error in poll job execution',
      );
    }
  }
}
