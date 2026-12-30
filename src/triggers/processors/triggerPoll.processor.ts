import { getHeapStatistics } from 'node:v8';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { DelayedError, Job } from 'bullmq';
import { TRIGGER_POLL_QUEUE, TriggerPollScheduler, type PollJobData } from '../services/triggerPollScheduler.service.js';
import { POLLS_PER_ORG, TriggerPollGate, type PollAdmission } from '../services/triggerPollGate.service.js';
import { BULL_WORKER_OPTIONS } from '../../shared/bullWorkerOptions.js';
import { workerCloseable } from '../../shared/bullmqShutdownGuard.js';
import { posIntEnv } from '../../shared/config/posIntEnv.js';
import { ShutdownCoordinator } from '../../shared/shutdownCoordinator.js';

const MB = 1024 * 1024;
const MAX_DEFAULT_POLLS = 10;
/** Each poll can have one message that it received before there was memory for it. */
const HEAP_PER_POLL = 64 * MB;

/** How many polls the heap has room for: 8 in a container with 1 GB, 10 from about 1.2 GB on. */
export function defaultPollConcurrency(heapLimit = getHeapStatistics().heap_size_limit): number {
  return Math.max(2, Math.min(MAX_DEFAULT_POLLS, Math.floor(heapLimit / HEAP_PER_POLL)));
}

/**
 * Polls one pod runs at the same time. A long poll on an empty queue takes up to
 * 20 s, so at BullMQ's default of 1 a few idle triggers delay everyone else's
 * (runner-110-02).
 */
const POLL_CONCURRENCY = posIntEnv(process.env.TRIGGER_POLL_CONCURRENCY, defaultPollConcurrency());

/**
 * How soon a job asks again when its organization is at its limit. A place that
 * comes free stays empty until the next in line asks for it, so those ask often.
 */
const WAIT_RETRY_MIN_MS = 500;
const WAIT_RETRY_MAX_MS = 2_000;
const waitRetryMs = (ahead: number): number => Math.min(WAIT_RETRY_MAX_MS, WAIT_RETRY_MIN_MS * (1 + Math.floor(ahead / POLLS_PER_ORG)));

/**
 * BullMQ processor for the `trigger-poll` queue.
 *
 * Each job encapsulates a single POLLING trigger's execution cycle:
 * resolve credentials → call vendor poll function → enqueue flow runs → advance cursor.
 *
 * TriggerPollGate decides first: a trigger that is being polled is skipped, and a
 * job over its organization's limit goes back to the queue instead of waiting in
 * a worker slot that another organization needs.
 *
 * Failures are logged but NOT re-thrown to BullMQ — a transient poll failure
 * (rate limit, temporary API outage) should not stall the queue and cause
 * exponential backoff. The trigger will fire again at its next interval.
 */
@Processor(TRIGGER_POLL_QUEUE, { ...BULL_WORKER_OPTIONS, concurrency: POLL_CONCURRENCY })
@Injectable()
export class TriggerPollProcessor extends WorkerHost implements OnApplicationBootstrap {
  private readonly logger = new Logger(TriggerPollProcessor.name);

  constructor(
    private readonly scheduler: TriggerPollScheduler,
    private readonly gate: TriggerPollGate,
    private readonly shutdownCoordinator: ShutdownCoordinator,
  ) {
    super();
  }

  // SHUTDOWN-DRAIN-HANG: see bullmqShutdownGuard.ts. Not onModuleInit —
  // `this.worker` does not exist until @nestjs/bullmq's own onModuleInit has run.
  onApplicationBootstrap(): void {
    this.shutdownCoordinator.register(workerCloseable(this.worker, TRIGGER_POLL_QUEUE));
  }

  async process(job: Job<PollJobData>, token?: string): Promise<void> {
    const { triggerId, organizationId } = job.data;
    let admission: PollAdmission;
    try {
      admission = await this.gate.enter(organizationId, triggerId, String(job.id));
    } catch (err) {
      this.logger.warn('Poll skipped: Redis gives no answer', { err, triggerId, organizationId });
      return;
    }
    if (admission.outcome === 'SKIP') return;
    if (admission.outcome === 'WAIT') {
      await job.moveToDelayed(Date.now() + waitRetryMs(admission.ahead), token);
      throw new DelayedError();
    }
    try {
      // A server of the version before made this schedule, as a repeatable job, after our last start.
      if (job.repeatJobKey && job.repeatJobKey !== triggerId) {
        await this.scheduler.syncSchedule(triggerId).catch((err: unknown) => this.logger.warn('Failed to convert a poll schedule', { err, triggerId }));
      }
      await this.scheduler.executePoll(triggerId, organizationId, admission.waitedMs);
    } catch (err) {
      // Do not re-throw: transient poll failures should not retry via BullMQ.
      // The next poll will attempt again.
      this.logger.error('Unhandled error in poll job execution', { err, triggerId, organizationId, jobId: job.id });
    } finally {
      await admission.release();
    }
  }
}
