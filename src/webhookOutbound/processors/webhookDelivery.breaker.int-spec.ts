/**
 * RES-SVC-11r — the per-host webhook circuit breaker against a REAL BullMQ
 * queue/worker and a REAL Redis.
 *
 * This item was deferred out of RES-SVC-11 precisely because mocks cannot
 * answer the questions that decide whether it drops customer webhooks:
 *
 *  - does `job.moveToDelayed` inside a processor really leave `attemptsMade`
 *    alone, or does the deferral silently eat one of the 5 attempts?
 *  - does throwing `DelayedError` afterwards really stop the worker from ALSO
 *    completing/failing the job (a second terminal transition on a job that is
 *    no longer active)?
 *  - does a tripped host actually leave other hosts' deliveries alone?
 *  - does the breaker really fail open when ITS Redis is gone?
 *
 * Every one of those is a property of bullmq@5.80.5's Lua + worker loop, so
 * they are pinned here against the installed version. `fetchPinned` is the one
 * thing mocked — the processor's egress guard rejects loopback by design, so a
 * local test server is unreachable through it, and HTTP is not this file's
 * subject anyway.
 */
import { jest as jestEsm } from '@jest/globals';
import { GenericContainer, StartedTestContainer } from 'testcontainers';
import { Redis } from 'ioredis';
import { DelayedError, Queue, Worker, type Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import type { WebhookDeliveryJobData } from '../services/webhookOutboundDispatcher.service.js';
import type { WebhookDelivery } from '@kineticflux/shared-dto';

// Short enough that a half-open probe is observable inside a test, long enough
// that a deferred job is reliably still sitting in the delayed set when the
// assertions run. Set BEFORE the dynamic imports below, because the breaker's
// config constants are read at module-evaluation time.
const COOLDOWN_MS = 2_000;
process.env.WEBHOOK_CB_COOLDOWN_MS = String(COOLDOWN_MS);
process.env.WEBHOOK_CB_THRESHOLD = '3';
process.env.WEBHOOK_CB_WINDOW_MS = '60000';

/** Per-host scripted responses for the mocked egress. */
type HostBehaviour = { kind: 'ok' } | { kind: 'status'; status: number } | { kind: 'network' };
const behaviourByHost = new Map<string, HostBehaviour>();
const fetchedHosts: string[] = [];

const fetchPinned = jest.fn(async (rawUrl: string, _init: unknown, consume: (resp: unknown) => Promise<unknown>) => {
  const host = new URL(rawUrl).hostname;
  fetchedHosts.push(host);
  const behaviour = behaviourByHost.get(host) ?? { kind: 'ok' };
  if (behaviour.kind === 'network') throw new Error('ECONNREFUSED');
  const status = behaviour.kind === 'ok' ? 202 : behaviour.status;
  return consume({ ok: status >= 200 && status < 300, status, text: () => Promise.resolve('') });
});

class SsrfPolicyError extends Error {}
class DnsUnavailableError extends SsrfPolicyError {}
class RedirectPolicyError extends Error {}

jestEsm.unstable_mockModule('../../shared/network/fetchPinned.js', () => ({ fetchPinned, SsrfPolicyError, DnsUnavailableError, RedirectPolicyError }));

const { WebhookDeliveryProcessor } = await import('./webhookDelivery.processor.js');
const { WebhookCircuitBreakerService } = await import('../services/webhookCircuitBreaker.service.js');
const { webhookCircuitBreakerKey, webhookCircuitBreakerOpenKey, WEBHOOK_CB_THRESHOLD } = await import('../services/webhookCircuitBreaker.js');

const DEAD_HOST = 'dead.example.test';
const LIVE_HOST = 'live.example.test';

let container: StartedTestContainer;
let redis: Redis;
let connection: { host: string; port: number };

beforeAll(async () => {
  container = await new GenericContainer('redis:7').withExposedPorts(6379).withStartupTimeout(60_000).start();
  connection = { host: container.getHost(), port: container.getMappedPort(6379) };
  redis = new Redis({ ...connection, maxRetriesPerRequest: null });
}, 120_000);

afterAll(async () => {
  redis?.disconnect();
  await container?.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  behaviourByHost.clear();
  fetchedHosts.length = 0;
  await redis.flushall();
});

/** Delivery-log + event sinks: this file is about queue mechanics, not rows. */
function makeSinks(): { repo: { save: jest.Mock; create: jest.Mock }; events: { sendMessage: jest.Mock }; secretRefs: { resolve: jest.Mock } } {
  return {
    repo: { save: jest.fn(() => Promise.resolve({})), create: jest.fn((v: Partial<WebhookDelivery>) => v) },
    events: { sendMessage: jest.fn(() => Promise.resolve(undefined)) },
    secretRefs: { resolve: jest.fn(() => Promise.resolve('')) },
  };
}

interface Harness {
  queue: Queue<WebhookDeliveryJobData>;
  worker: Worker<WebhookDeliveryJobData>;
  /** Terminal outcomes observed on the worker, in order. */
  completed: string[];
  failed: Array<{ id: string; message: string }>;
  /** Worker-level errors — a double-completion surfaces here, not as a rejection. */
  workerErrors: Error[];
  breakerRedis: Redis;
}

/**
 * A uniquely-named queue + a real Worker running the REAL processor, so no test
 * inherits another's jobs or Redis state.
 *
 * `breakerRedisOverride` lets the fail-open test point the breaker (and only the
 * breaker) at a dead Redis while BullMQ keeps its healthy connection.
 */
async function withHarness(body: (h: Harness) => Promise<void>, breakerRedisOverride?: Redis): Promise<void> {
  const name = `webhooks-delivery-int-${randomUUID()}`;
  const queue = new Queue<WebhookDeliveryJobData>(name, { connection });
  const breakerRedis = breakerRedisOverride ?? new Redis({ ...connection, maxRetriesPerRequest: null });
  const breaker = new WebhookCircuitBreakerService(breakerRedis);
  const { repo, events, secretRefs } = makeSinks();
  const processor = new WebhookDeliveryProcessor(repo as never, secretRefs as never, events as never, breaker, { register: jest.fn() } as never);

  const completed: string[] = [];
  const failed: Array<{ id: string; message: string }> = [];
  const workerErrors: Error[] = [];

  // Bound straight through the way @nestjs/bullmq does it (`bull.explorer.ts`:
  // `new Worker(queueName, instance.process.bind(instance), …)`), so the token
  // this spec exercises is the same one production gets.
  const worker = new Worker<WebhookDeliveryJobData>(name, (job, token) => processor.process(job, token), { connection, concurrency: 8 });
  worker.on('completed', (job) => completed.push(job.id ?? '?'));
  worker.on('failed', (job, err) => failed.push({ id: job?.id ?? '?', message: err.message }));
  worker.on('error', (err) => workerErrors.push(err));

  try {
    await worker.waitUntilReady();
    await body({ queue, worker, completed, failed, workerErrors, breakerRedis });
  } finally {
    await worker.close();
    await queue.obliterate({ force: true }).catch(() => undefined);
    await queue.close();
    // `quit()` rather than `disconnect()`: each harness opens its own client and
    // BullMQ opens several more, and a synchronous disconnect leaves the sockets
    // to be reaped after the test ends — enough, across 7 harnesses, for jest to
    // report the worker as not exiting gracefully. Waiting for the QUIT keeps
    // teardown honest instead of leaning on the tier's `forceExit`.
    if (!breakerRedisOverride) await breakerRedis.quit().catch(() => undefined);
  }
}

function jobData(host: string, organizationId = 'org1'): WebhookDeliveryJobData {
  return {
    deliveryId: randomUUID(),
    flowRunId: 'r1',
    flowId: 'f1',
    organizationId,
    webhookUrl: `https://${host}/hook`,
    webhookSecretRefId: null,
    body: {
      event: 'run.terminal',
      flowId: 'f1',
      flowRunId: 'r1',
      status: 'SUCCEEDED',
      attempt: 1,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      error: null,
      totalCostMicros: '0',
      triggeredBy: 'WEBHOOK',
      timestamp: '2026-08-18T00:00:00Z',
    },
  };
}

/** Enqueues with the dispatcher's real retry policy (5 attempts). */
async function enqueue(queue: Queue<WebhookDeliveryJobData>, host: string, organizationId?: string): Promise<Job<WebhookDeliveryJobData>> {
  return queue.add('deliver', jobData(host, organizationId), { attempts: 5, backoff: { type: 'exponential', delay: 50 }, removeOnComplete: false, removeOnFail: false });
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Pre-trips the breaker for a host without going through a delivery. */
async function tripBreaker(host: string, cooldownMs = COOLDOWN_MS): Promise<void> {
  await redis.set(webhookCircuitBreakerKey(`org1:${host}`), String(WEBHOOK_CB_THRESHOLD));
  await redis.set(webhookCircuitBreakerOpenKey(`org1:${host}`), '1', 'PX', cooldownMs);
}

/** `attemptsMade` read straight off the job hash — `atm` is absent until first bumped. */
async function attemptsMadeInRedis(queueName: string, jobId: string): Promise<number> {
  return Number((await redis.hget(`bull:${queueName}:${jobId}`, 'atm')) ?? '0');
}

describe('webhook delivery circuit breaker — BullMQ mechanics (real Redis)', () => {
  it('defers a job for a tripped host WITHOUT consuming an attempt', async () => {
    await withHarness(async ({ queue, completed, failed, workerErrors }) => {
      // A long cooldown so the job is still parked when the assertions run.
      await tripBreaker(DEAD_HOST, 60_000);
      const job = await enqueue(queue, DEAD_HOST);

      await waitFor(async () => (await job.getState()) === 'delayed', 15_000, 'job to land in the delayed set');

      const parked = await queue.getJob(job.id!);
      // THE assertion this whole item exists for: the retry budget is intact, so
      // a receiver that comes back still gets all 5 tries. `Job.moveToDelayed`
      // passes skipAttempt:true and the Lua only bumps `atm` when that flag is
      // "0" (scripts/moveToDelayed-12.js).
      expect(parked?.attemptsMade).toBe(0);
      // ...read straight off the job hash too, so this cannot pass on a stale
      // in-memory Job instance.
      expect(await attemptsMadeInRedis(queue.name, job.id!)).toBe(0);
      // A cooldown-sized delay, which is what distinguishes a BREAKER deferral
      // from an ordinary 50ms retry backoff also landing the job in 'delayed'.
      // (The 60s here is the MARKER's TTL — how long the breaker stays open —
      // which is deliberately independent of how long any one job is parked.)
      expect(parked?.delay).toBeGreaterThanOrEqual(COOLDOWN_MS);

      // No wire traffic, and no terminal transition of any kind: DelayedError
      // makes Worker.handleFailed return before moveToFailed, so the job is
      // neither completed nor failed — the double-completion this contract
      // prevents would show up as a worker 'error'.
      expect(fetchedHosts).toEqual([]);
      expect(completed).toEqual([]);
      expect(failed).toEqual([]);
      expect(workerErrors).toEqual([]);
    });
  });

  it('leaves other hosts alone — a tripped host must not stall anyone else', async () => {
    await withHarness(async ({ queue, completed }) => {
      await tripBreaker(DEAD_HOST, 60_000);
      const dead = await enqueue(queue, DEAD_HOST);
      const live = await Promise.all([enqueue(queue, LIVE_HOST), enqueue(queue, LIVE_HOST), enqueue(queue, LIVE_HOST)]);

      await waitFor(() => completed.length === 3, 15_000, 'the three healthy-host deliveries to complete');

      expect(completed.sort()).toEqual(live.map((j) => j.id!).sort());
      expect(fetchedHosts).toEqual([LIVE_HOST, LIVE_HOST, LIVE_HOST]);
      expect(await dead.getState()).toBe('delayed');
    });
  });

  it('half-open: once the cooldown lapses the next job probes for real, and a success closes the breaker', async () => {
    await withHarness(async ({ queue, completed }) => {
      await tripBreaker(DEAD_HOST);
      const job = await enqueue(queue, DEAD_HOST);

      await waitFor(async () => (await job.getState()) === 'delayed', 15_000, 'the initial deferral');
      expect(fetchedHosts).toEqual([]);

      // The marker's TTL is the cooldown, so it expires on its own; the deferred
      // job wakes at cooldown + jitter and probes.
      await waitFor(() => completed.length === 1, 20_000, 'the half-open probe to deliver');

      expect(fetchedHosts).toEqual([DEAD_HOST]);
      const delivered = await queue.getJob(job.id!);
      // Still on its first attempt: the deferral cost it nothing.
      expect(delivered?.attemptsMade).toBe(1);
      // A successful probe clears BOTH keys — breaker closed.
      expect(await redis.exists(webhookCircuitBreakerOpenKey(`org1:${DEAD_HOST}`))).toBe(0);
      expect(await redis.exists(webhookCircuitBreakerKey(`org1:${DEAD_HOST}`))).toBe(0);
    });
  }, 40_000);

  it('half-open: a failed probe re-trips, and the job is deferred again with its attempts still intact', async () => {
    await withHarness(async ({ queue, failed }) => {
      behaviourByHost.set(DEAD_HOST, { kind: 'status', status: 503 });
      // One short of the threshold, so the single failed probe below trips it.
      await redis.set(webhookCircuitBreakerKey(`org1:${DEAD_HOST}`), String(WEBHOOK_CB_THRESHOLD - 1));

      const job = await enqueue(queue, DEAD_HOST);
      await waitFor(() => failed.length === 1, 15_000, 'the probe to fail');

      // The probe itself is an ordinary failed attempt — that one IS consumed.
      expect(fetchedHosts).toEqual([DEAD_HOST]);
      expect(await redis.exists(webhookCircuitBreakerOpenKey(`org1:${DEAD_HOST}`))).toBe(1);

      // Its BullMQ backoff retry (50ms) now meets an open breaker and is
      // deferred rather than burning a second attempt on a host known to be
      // down. The cooldown-sized `delay` is the discriminator: a job merely
      // waiting out its retry backoff is ALSO in 'delayed', so asserting the
      // state alone would pass without the breaker doing anything.
      await waitFor(async () => ((await queue.getJob(job.id!))?.delay ?? 0) >= COOLDOWN_MS, 15_000, 'the retry to be deferred for a cooldown');
      const parked = await queue.getJob(job.id!);
      expect(await parked!.getState()).toBe('delayed');
      expect(parked?.attemptsMade).toBe(1);
      // Still exactly one dial-out: the deferral replaced the second attempt.
      expect(fetchedHosts).toEqual([DEAD_HOST]);
    });
  }, 40_000);

  it('leaves the deliveries of other organizations to the same host alone (svc-121-05)', async () => {
    await withHarness(async ({ queue, completed }) => {
      await tripBreaker(DEAD_HOST);
      await enqueue(queue, DEAD_HOST);
      await enqueue(queue, DEAD_HOST, 'org2');
      await waitFor(() => completed.length === 1, 15_000, 'the delivery of the other organization');
      expect(fetchedHosts).toEqual([DEAD_HOST]);
    });
  }, 40_000);

  it('trips on its own after THRESHOLD real failures, then stops touching the host', async () => {
    await withHarness(async ({ queue, failed }) => {
      behaviourByHost.set(DEAD_HOST, { kind: 'network' });
      await enqueue(queue, DEAD_HOST);

      // Attempts 1..3 hit the network and trip the breaker on the third; from
      // then on the retries are deferred instead of dialling a dead host.
      await waitFor(() => fetchedHosts.length >= WEBHOOK_CB_THRESHOLD, 15_000, 'the threshold to be reached');
      await waitFor(async () => (await redis.exists(webhookCircuitBreakerOpenKey(`org1:${DEAD_HOST}`))) === 1, 15_000, 'the breaker to trip');

      const attemptsAtTrip = fetchedHosts.length;
      await new Promise((r) => setTimeout(r, 500));
      expect(fetchedHosts.length).toBe(attemptsAtTrip);
      expect(failed.length).toBeGreaterThanOrEqual(1);
    });
  }, 40_000);

  it('FAILS OPEN when the breaker Redis is unreachable — deliveries carry on', async () => {
    // A real ioredis client that is genuinely down: connected to the container,
    // then closed, with the offline queue off so every subsequent command
    // REJECTS rather than parking. Modelling the outage this way (instead of
    // pointing at a closed port and letting a retryStrategy churn) keeps the
    // teardown deterministic — a reconnect loop racing the close leaves a socket
    // behind that outlives the test.
    //
    // The other half of this in production is `commandTimeout` on
    // SHARED_REDIS_CLIENT: with `maxRetriesPerRequest: null` and the offline
    // queue ON, a command issued during an outage never settles at all, so the
    // processor would HANG here rather than degrade and every fail-open catch
    // would be dead code. See `shared/shared.module.ts` and the timeout-rejection
    // cases in webhookCircuitBreaker.service.spec.ts.
    const deadRedis = new Redis({ ...connection, maxRetriesPerRequest: null, enableOfflineQueue: false });
    deadRedis.on('error', () => undefined);
    await new Promise((resolve) => deadRedis.once('ready', resolve));
    deadRedis.disconnect();
    // Proof the client really is dead before the breaker is handed it, so a
    // delivery below cannot pass for the wrong reason.
    await expect(deadRedis.exists('probe')).rejects.toThrow();

    await withHarness(async ({ queue, completed }) => {
      // Marker present in the REAL Redis, but the breaker cannot see it.
      await tripBreaker(DEAD_HOST, 60_000);
      await enqueue(queue, DEAD_HOST);
      await waitFor(() => completed.length === 1, 20_000, 'the delivery to go through despite the breaker being down');
      expect(fetchedHosts).toEqual([DEAD_HOST]);
    }, deadRedis);
  }, 40_000);

  it('pins the bullmq@5.80.5 contract: moveToDelayed needs the token, and DelayedError is what stops the second transition', async () => {
    await withHarness(async ({ queue, worker, failed, completed, workerErrors }) => {
      const job = await enqueue(queue, LIVE_HOST);
      await waitFor(() => completed.length === 1, 15_000, 'the baseline delivery');
      expect(failed).toEqual([]);

      // The token is a real per-attempt lock token, not a placeholder: calling
      // moveToDelayed without one on a job that is no longer active is rejected,
      // which is exactly why deferForCooldown treats a missing token as
      // "deliver normally" rather than pressing on.
      const finished = await queue.getJob(job.id!);
      await expect(finished!.moveToDelayed(Date.now() + 1_000, 'not-the-real-token')).rejects.toThrow();

      // And the marker class the processor throws is bullmq's own — an
      // impostor with the right shape would not be special-cased by
      // Worker.handleFailed.
      expect(new DelayedError('x').name).toBe('DelayedError');
      expect(workerErrors).toEqual([]);
      expect(worker.isRunning()).toBe(true);
    });
  });
});
