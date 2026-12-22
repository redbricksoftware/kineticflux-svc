/**
 * CHAOS scenario 2 — **Redis dies under a running svc, then comes back.**
 *
 * Scenario 1 covers the cold case (Redis already gone at boot). This is the hot
 * one: a healthy pod, serving traffic, loses Redis mid-flight. The audit's
 * failure mode was that svc did not fail — it HUNG, because every ioredis client
 * sets `maxRetriesPerRequest: null`, which is the only setting that flushes the
 * offline queue with an error. A command issued during the outage simply never
 * settled.
 *
 * Pinned here:
 *
 *  - **liveness survives** — `GET /health` still answers in well under a second
 *    while Redis is down (RES-SVC-4's `@SkipThrottle()` on `AppController`).
 *  - **the throttled path degrades instead of hanging** — a route that DOES go
 *    through the Redis-backed `ThrottlerRedisStorage` still produces a response,
 *    bounded by RES-SVC-1's `commandTimeout: 2000` on `SHARED_REDIS_CLIENT`.
 *  - **run enqueue throws instead of blocking** — RES-SVC-3's 5s `withDeadline`
 *    around `queue.add`, without which BullMQ's `waitUntilReady()` waited on an
 *    ioredis `'end'` event that an infinite `retryStrategy` never emits. The
 *    committed-row recovery (`PostCommitEnqueueError` → dedup-claim confirm →
 *    boot reconciler) is unreachable unless that add actually throws.
 *  - **recovery needs no restart** — readiness reports Redis as up once it is back.
 *  - **SHUTDOWN-DRAIN-HANG: `app.close()` itself completes, bounded** — a
 *    SEPARATE app instance (its own module graph, so closing it cannot disturb
 *    the shared `app` the rest of this file depends on) boots while Redis is
 *    still up — so its BullMQ Queue/Worker connections reach `'ready'`, the
 *    precondition for the bug — then Redis goes down and the REAL
 *    `INestApplication#close()` (not the `closeChaosApp` workaround, which
 *    races a bounded timeout specifically BECAUSE this used to hang) is timed
 *    directly. Before the fix this did not return at all; see
 *    `shutdownCoordinator.ts`.
 *
 * The outage is a real `docker stop` on a container bound to a FIXED host port,
 * so `REDIS_URL` stays valid across it (see helpers/chaosInfra.ts).
 */
import type { INestApplication } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { pointAppAtChaosPostgres, pointAppAtChaosRedis, sleep, startChaosPostgres, startChaosRedis, type ChaosContainer } from './helpers/chaosInfra.js';
import { httpServer } from '../helpers/http.js';
import { closeChaosApp, createChaosApp } from './helpers/chaosApp.js';
import { assertShutdownInstrumented, instrumentShutdownHooks, type ShutdownHookTracker } from './helpers/shutdownHangDiagnostic.js';

/**
 * Ceiling for the REAL `app.close()` with Redis down. Nothing should wait out a
 * timeout, so this is headroom over a sub-second close — and well under
 * `SHUTDOWN_BUDGET_MS`, so a close that only returns because the shared deadline
 * rescued it FAILS here.
 */
const APP_CLOSE_BUDGET_MS = 5_000;
/** When to stop waiting for a hung close and report which hooks are stuck. */
const APP_CLOSE_GIVE_UP_MS = 45_000;

/** See scenario 1 — k8s' default liveness `timeoutSeconds` is 1. */
const LIVENESS_BUDGET_MS = 500;

/**
 * `SHARED_REDIS_CLIENT`'s `commandTimeout` is 2s (RES-SVC-1), so a throttled
 * request during an outage should answer in a shade over that. 5s is the
 * headroom; a hang would blow straight past it.
 */
const THROTTLED_ROUTE_BUDGET_MS = 5_000;

/**
 * `QUEUE_ADD_TIMEOUT_MS` is 5s (RES-SVC-3). 8s leaves room for the surrounding
 * transaction without being loose enough to pass if the bound disappeared.
 */
const ENQUEUE_BUDGET_MS = 8_000;

describe('chaos: Redis dies under a running svc', () => {
  let pg: ChaosContainer;
  let redis: ChaosContainer;
  let app: INestApplication;
  /**
   * A SEPARATE module graph from `app`, existing solely so the
   * "app.close() completes, bounded" test can close a REAL app for real
   * without disturbing `app`, which every other test in this file still needs
   * live. Built here (Redis still up) so its Queue/Worker connections reach
   * `'ready'` before the outage — the precondition for SHUTDOWN-DRAIN-HANG.
   * Closed by the dedicated test below, not by this file's `afterAll`.
   */
  let closeTimingApp: INestApplication | undefined;
  /** Instrumented BEFORE init() so the close-timing test can report a per-hook duration breakdown regardless of pass/fail. */
  let closeTimingTracker: ShutdownHookTracker;

  beforeAll(async () => {
    [pg, redis] = await Promise.all([startChaosPostgres(), startChaosRedis()]);

    pointAppAtChaosPostgres(pg);
    pointAppAtChaosRedis(redis);

    const { AppModule } = await import('../../src/app.module.js');
    const { Test } = await import('@nestjs/testing');
    const { BudgetGate } = await import('../../src/budget/services/budgetGate.service.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      // The credit gate is the FIRST thing `enqueue()` awaits and it round-trips
      // to token-svc, which this tier deliberately cannot reach (setup-chaos-env
      // points TOKEN_SVC_BASE_URL at an unroutable host). Left real, every
      // enqueue would stop at a 503 BUDGET_CHECK_UNAVAILABLE and never reach the
      // queue hand-off this spec exists to exercise. The gate's own
      // degraded-posture behaviour is covered by its unit + e2e specs; nothing
      // here is asserting it.
      .overrideProvider(BudgetGate)
      .useValue({
        assertCreditsAvailable: (): Promise<void> => Promise.resolve(),
        assertWithinBudget: (): Promise<void> => Promise.resolve(),
      })
      .compile();

    app = await createChaosApp(moduleRef);

    // Independent compile — sharing `moduleRef` would share provider
    // INSTANCES (the same Queue/Worker/Redis clients `app` depends on), so
    // closing this one for the timing test below would tear those out from
    // under every other test in this file.
    const closeTimingModuleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    closeTimingApp = closeTimingModuleRef.createNestApplication();
    // Instrument AFTER compile() (which instantiates the providers) and BEFORE
    // init(), same rule as instrumentLifecycleHooks — so the tracker sees the
    // real, fully-wired provider graph.
    closeTimingTracker = instrumentShutdownHooks(closeTimingModuleRef);
    assertShutdownInstrumented(closeTimingTracker);
    await closeTimingApp.init();
  });

  afterAll(async () => {
    try {
      await closeChaosApp(app);
      // Defensive only: the dedicated test below closes and clears this. Still
      // present here in case that test never ran (an earlier failure aborted
      // the suite) — `closeChaosApp` is itself bounded, so this cannot hang
      // teardown even if the regression this file exists to catch came back.
      await closeChaosApp(closeTimingApp);
    } finally {
      // Stop both regardless of which assertion failed; `stop()` is idempotent
      // and swallows its own errors so teardown can never mask a test failure.
      await Promise.allSettled([redis?.stop(), pg?.stop()]);
    }
  });

  it('is healthy and READY before the outage', async () => {
    await request(httpServer(app)).get('/health').expect(200);
    const res = await request(httpServer(app)).get('/health/ready');
    expect(res.status).toBe(200);
    expect((res.body as { status: string }).status).toBe('ready');
  });

  describe('while Redis is down', () => {
    beforeAll(async () => {
      await redis.down();
      // Give ioredis a beat to observe the socket close and enter its reconnect
      // loop, so the assertions below measure the STEADY-STATE outage rather
      // than the instant of disconnection.
      await sleep(1_000);
    });

    afterAll(async () => {
      await redis.up();
    });

    it('still answers GET /health in well under a second', async () => {
      const startedAt = Date.now();
      const res = await request(httpServer(app)).get('/health');
      const elapsedMs = Date.now() - startedAt;

      expect(res.status).toBe(200);
      expect(elapsedMs).toBeLessThan(LIVENESS_BUDGET_MS);
    });

    it('stays READY and names redis as degraded (svc-911-01)', async () => {
      const res = await request(httpServer(app)).get('/health/ready').expect(200);
      const body = res.body as { degraded: string[]; dependencies: Record<string, { status: string }> };
      expect(body.degraded.join(' | ')).toMatch(/redis/i);
      expect(body.dependencies.redis).toMatchObject({ status: 'down' });
    });

    it('answers a THROTTLED route — degraded, not hung', async () => {
      // The global ThrottlerGuard carries `skipIf: () => NODE_ENV === 'test'`,
      // evaluated PER REQUEST. Every test tier therefore runs with the
      // Redis-backed throttler bypassed — which is exactly the guard the audit
      // named as the reason a Redis outage hung `GET /health`. Flipping NODE_ENV
      // for the duration of this one request is the only way to put
      // ThrottlerRedisStorage back on the path without changing production code
      // or booting the whole tier outside NODE_ENV=test.
      const previousNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';
      try {
        const startedAt = Date.now();
        // Any authenticated route will do — the throttler runs BEFORE the auth
        // guard, so what comes back (401) is proof the request got past the
        // throttler at all. The invariant is "a response arrives, bounded".
        const res = await request(httpServer(app)).get(`/organizations/${randomUUID()}/flows`);
        const elapsedMs = Date.now() - startedAt;

        expect(elapsedMs).toBeLessThan(THROTTLED_ROUTE_BUDGET_MS);
        // Today this is a 500: `ThrottlerRedisStorage.increment` rejects when
        // `commandTimeout` fires and `ThrottlerGuard` has no catch, so the
        // rejection reaches the global filter. That is DEGRADED — the request
        // completes and the caller can retry. The audit's [S] follow-up (an
        // in-memory fallback counter) would turn this into a 401; both satisfy
        // the invariant under test, which is why the assertion admits either.
        expect([401, 429, 500, 503]).toContain(res.status);
      } finally {
        process.env.NODE_ENV = previousNodeEnv;
      }
    });

    it('fails the queue hand-off with a bounded deadline error instead of blocking', async () => {
      const { RunsEnqueueService } = await import('../../src/runs/services/runsEnqueue.service.js');
      const { DeadlineExceededError } = await import('../../src/shared/withDeadline.js');
      const { RunPriorityTierENUM } = await import('@kineticflux/shared-dto');
      const enqueueSvc = app.get(RunsEnqueueService);

      const startedAt = Date.now();
      await expect(
        enqueueSvc.enqueueRun({
          flowRunId: randomUUID(),
          tier: RunPriorityTierENUM.DEFAULT,
          enqueueNonce: randomUUID(),
          executionTargetAgentId: null,
        }),
      ).rejects.toBeInstanceOf(DeadlineExceededError);
      expect(Date.now() - startedAt).toBeLessThan(ENQUEUE_BUDGET_MS);
    });

    it('maps a post-commit enqueue failure to PostCommitEnqueueError, bounded', async () => {
      const { DataSource } = await import('typeorm');
      const { RunsEnqueueService } = await import('../../src/runs/services/runsEnqueue.service.js');
      const { PostCommitEnqueueError } = await import('../../src/runs/exceptions/postCommitEnqueue.exception.js');
      const { RunTriggerENUM } = await import('@kineticflux/shared-dto');
      const { seedOrgAndFlow, deleteSeededOrg } = await import('../helpers/seedFixtures.js');

      const ds = app.get(DataSource);
      const { org, flow } = await seedOrgAndFlow(ds);
      try {
        const startedAt = Date.now();
        // The FlowRun row commits, then the post-commit `queue.add` hits the dead
        // Redis. The distinct error type is what lets a webhook ingress CONFIRM
        // its dedup claim (the run exists; the reconciler will re-enqueue it)
        // rather than release it and double-run the flow.
        const err = await enqueueAndCapture(app.get(RunsEnqueueService), {
          organizationId: org.organizationId,
          flowId: flow.flowId,
          triggeredBy: RunTriggerENUM.API,
        });
        const elapsedMs = Date.now() - startedAt;

        expect(err).toBeInstanceOf(PostCommitEnqueueError);
        expect((err as InstanceType<typeof PostCommitEnqueueError>).flowRunId).toEqual(expect.any(String));
        expect(elapsedMs).toBeLessThan(ENQUEUE_BUDGET_MS);
      } finally {
        await deleteSeededOrg(ds, org.organizationId).catch(() => undefined);
      }
    });

    it('SHUTDOWN-DRAIN-HANG: app.close() completes, bounded, with Redis down', async () => {
      // The REAL close — not closeChaosApp, which exists specifically to work
      // AROUND this hang by racing a timeout and discarding the result. Using
      // it here would make this test pass whether or not the fix is present.
      // closeTimingApp booted while Redis was up (see the outer beforeAll), so
      // its BullMQ Queue/Worker connections reached 'ready' — the precondition
      // for the bug: only an established client falls into reconnect backoff.
      const target = closeTimingApp;
      if (!target) throw new Error('closeTimingApp was not built in beforeAll');

      // Raced, so a hang still produces the per-hook report below instead of an
      // anonymous jest timeout.
      const startedAt = Date.now();
      const closed = await Promise.race([target.close().then(() => true), sleep(APP_CLOSE_GIVE_UP_MS).then(() => false)]);
      const elapsedMs = Date.now() - startedAt;
      // Always logged (not only on failure): it is what makes a future
      // regression in this bound diagnosable.
      console.log(`app.close() took ${elapsedMs}ms\n${closeTimingTracker.reportDurations()}`);

      expect(closed ? 'closed' : closeTimingTracker.reportPending()).toBe('closed');
      expect(elapsedMs).toBeLessThan(APP_CLOSE_BUDGET_MS);
      // Closed now — the outer afterAll's defensive closeChaosApp call becomes
      // a no-op double-close rather than doing the real work twice.
      closeTimingApp = undefined;
    }, 60_000);
  });

  it('reports Redis as up again once it is back — no restart', async () => {
    // `redis.up()` already waited for the container to answer PING; the retry
    // loop here covers ioredis' own reconnect backoff (≤2s per attempt).
    const deadline = Date.now() + 30_000;
    let lastStatus: string | undefined;
    for (;;) {
      const res = await request(httpServer(app)).get('/health/ready');
      lastStatus = (res.body as { dependencies: Record<string, { status: string }> }).dependencies.redis?.status;
      if (lastStatus === 'up' || Date.now() > deadline) break;
      await sleep(500);
    }
    expect(lastStatus).toBe('up');
  });
});

/**
 * Runs `enqueue` and returns whatever it threw. `expect(...).rejects` cannot be
 * used directly because the assertion needs the concrete instance to read
 * `flowRunId` off it.
 */
async function enqueueAndCapture(svc: { enqueue: (input: never) => Promise<unknown> }, input: unknown): Promise<unknown> {
  try {
    await svc.enqueue(input as never);
    return undefined;
  } catch (err) {
    return err;
  }
}
