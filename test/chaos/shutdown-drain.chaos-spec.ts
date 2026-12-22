/**
 * CHAOS scenario 5 — **svc is told to stop, with work in flight.**
 *
 * Real BullMQ and ioredis objects against a real Redis container, without the
 * rest of svc, so each case isolates one claim about `bullmqShutdownGuard.ts`.
 * `redis-killed-under-load` covers the same shutdown through the whole app.
 */
import { Worker as Thread } from 'node:worker_threads';
import { Queue, Worker, type Job } from 'bullmq';
import type { Redis } from 'ioredis';
import { queueCloseable, workerCloseable } from '../../src/shared/bullmqShutdownGuard.js';
import { SHUTDOWN_BUDGET_MS, ShutdownCoordinator } from '../../src/shared/shutdownCoordinator.js';
import { sleep, startChaosRedis, type ChaosContainer } from './helpers/chaosInfra.js';

/** Far above the milliseconds a forced close takes, far below any deadline that could be masking a hang. */
const OUTAGE_CLOSE_BUDGET_MS = 1_500;

/**
 * BullMQ can be driven into a retry loop that never leaves the microtask queue
 * (see `workerCloseable.force`). No jest timeout can fire on a blocked event
 * loop, so another thread has to turn that hang into a visible failure.
 */
function killIfEventLoopBlocked(withinMs: number): Thread {
  const message = `chaos: event loop blocked - the process did not reach the end of the test within ${withinMs}ms\\n`;
  return new Thread(`setTimeout(() => { require('node:fs').writeSync(2, '${message}'); process.kill(process.pid, 'SIGKILL'); }, ${withinMs});`, { eval: true });
}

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

  it.each([
    ['just after the deadline, Redis healthy', SHUTDOWN_BUDGET_MS + 1_500, false],
    ['during an outage that began mid-drain', 3_000, true],
  ])(
    'a job that settles %s leaves the process responsive',
    async (_when, durationMs, outage) => {
      const watchdog = killIfEventLoopBlocked(50_000);
      try {
        jobMs = durationMs;
        await queue.add('in-flight', {});
        await jobStarted;
        const elapsed = shutdown();
        if (outage) {
          await sleep(500);
          await redis.down();
        }
        expect(await elapsed).toBeLessThan(SHUTDOWN_BUDGET_MS + 2_000);

        // Past the point where the job has settled and BullMQ has reacted to it.
        await sleep(3_000);
        expect(finished).toEqual(['in-flight']);
      } finally {
        await watchdog.terminate();
      }
    },
    60_000,
  );

  it('only the blocking connection is mid-reconnect: the running job is still recorded', async () => {
    jobMs = 1_500;
    const job = await queue.add('in-flight', {});
    await jobStarted;
    const { blockingConnection } = worker as unknown as { blockingConnection: { client: Promise<Redis> } };
    const blocking = await blockingConnection.client;
    // Long backoff, so shutdown meets it in `reconnecting` rather than racing it.
    blocking.options.retryStrategy = () => 30_000;
    blocking.disconnect(true);
    await sleep(200);
    expect(blocking.status).toBe('reconnecting');

    await coordinator.beforeApplicationShutdown();

    expect(finished).toEqual(['in-flight']);
    expect(await job.getState()).toBe('completed');
    await coordinator.closePhase('producer');
  });
});
