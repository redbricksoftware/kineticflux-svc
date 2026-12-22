/**
 * CHAOS scenario 5 — **svc is told to stop, with work in flight.**
 *
 * Real BullMQ and ioredis objects against a real Redis container, without the
 * rest of svc, so each case isolates one claim about `bullmqShutdownGuard.ts`.
 * `redis-killed-under-load` covers the same shutdown through the whole app.
 */
import { Queue, Worker, type Job } from 'bullmq';
import { queueCloseable, workerCloseable } from '../../src/shared/bullmqShutdownGuard.js';
import { SHUTDOWN_BUDGET_MS, ShutdownCoordinator } from '../../src/shared/shutdownCoordinator.js';
import { sleep, startChaosRedis, type ChaosContainer } from './helpers/chaosInfra.js';

/** Far above the milliseconds a forced close takes, far below any deadline that could be masking a hang. */
const OUTAGE_CLOSE_BUDGET_MS = 1_500;

describe('chaos: shutdown with BullMQ work in flight', () => {
  let redis: ChaosContainer;
  let queue: Queue;
  let worker: Worker;
  let finished: string[];
  let startJob: () => void;
  let jobStarted: Promise<void>;
  let jobMs: number;
  let coordinator: ShutdownCoordinator;

  beforeEach(async () => {
    redis = await startChaosRedis();
    const connection = { host: redis.host, port: redis.hostPort, maxRetriesPerRequest: null };
    finished = [];
    jobMs = 0;
    jobStarted = new Promise((resolve) => (startJob = resolve));
    queue = new Queue('drain', { connection });
    worker = new Worker(
      'drain',
      async (job: Job) => {
        startJob();
        await sleep(jobMs);
        finished.push(job.name);
      },
      { connection },
    );
    queue.on('error', () => undefined);
    worker.on('error', () => undefined);
    await Promise.all([queue.waitUntilReady(), worker.waitUntilReady()]);
    coordinator = new ShutdownCoordinator();
    coordinator.register(workerCloseable(worker, 'drain'));
    coordinator.register(queueCloseable(queue));
  });

  afterEach(async () => {
    await redis.stop();
  });

  /** What Nest does: consumers, then the library's own worker hook, then producers. */
  async function shutdown(): Promise<number> {
    const startedAt = Date.now();
    await coordinator.beforeApplicationShutdown();
    await worker.close();
    await coordinator.closePhase('producer');
    return Date.now() - startedAt;
  }

  it('Redis healthy: lets the running job finish and records it as completed', async () => {
    jobMs = 1_500;
    const job = await queue.add('in-flight', {});
    await jobStarted;

    await coordinator.beforeApplicationShutdown();

    expect(finished).toEqual(['in-flight']);
    // Queue still open here — a request being drained could still enqueue.
    expect(await job.getState()).toBe('completed');
    await coordinator.closePhase('producer');
  });

  it('Redis down, worker idle: closes at once', async () => {
    await redis.down();
    await sleep(1_000);
    expect(await shutdown()).toBeLessThan(OUTAGE_CLOSE_BUDGET_MS);
  });

  it('Redis down with a job running and a command parked: closes at once', async () => {
    jobMs = 60_000;
    await queue.add('in-flight', {});
    await jobStarted;
    await redis.down();
    await sleep(1_000);
    const parked = queue.add('parked', {}).then(
      () => 'added',
      () => 'rejected',
    );

    expect(await shutdown()).toBeLessThan(OUTAGE_CLOSE_BUDGET_MS);
    expect(await parked).toBe('rejected');
  });

  it('Redis dies DURING the drain, under a job that overruns: the shared deadline still holds', async () => {
    jobMs = 60_000;
    await queue.add('in-flight', {});
    await jobStarted;
    const elapsed = shutdown();
    await sleep(500);
    await redis.down();
    expect(await elapsed).toBeLessThan(SHUTDOWN_BUDGET_MS + 2_000);
  }, 60_000);
});
