/**
 * CHAOS scenario 1 — **svc boots and stays answerable with Redis unreachable.**
 *
 * Pins RES-SVC-1 / -2 / -4 from meta/docs/resilience-audit/2026-08-18-svc.md,
 * whose #1 failure mode was: "Redis down ⇒ svc is 100% down, with no error
 * message, and cannot restart."
 *
 * Three separate defects made that true, and this spec fails if ANY of them
 * regresses:
 *
 *  - **RES-SVC-2** — `RunEventsConsumerService` / `StreamToPubSubBridge` awaited
 *    `XGROUP CREATE` in `onModuleInit`, which Nest runs inside `app.init()`
 *    BEFORE `listen()` binds the port. With `maxRetriesPerRequest: null` that
 *    await never settled, so the port was never bound and nothing was logged.
 *    → asserted by the fact that `app.listen(0)` returns at all, and by the
 *      bound-port assertion.
 *  - **RES-SVC-4** — `ThrottlerGuard` is `APP_GUARD` #1 on every route including
 *    the `@Public()` liveness probe, and its storage is Redis-backed. A Redis
 *    outage therefore hung `GET /health`, turning a blip into a fleet-wide
 *    restart storm. → asserted by the sub-second `/health` bound.
 *  - **RES-SVC-1 / -4** — there was no readiness endpoint at all, so an
 *    orchestrator could not tell "alive" from "alive but useless".
 *  - **svc-911-01** — that endpoint then took ALL pods out of rotation when only
 *    Redis was down, though people can still sign in and work (D42).
 *    → asserted by `GET /health/ready` answering 200 with redis in `degraded`.
 *
 * Postgres is a real container this spec starts; Redis is a port nothing is
 * listening on, so every connect is refused immediately.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { pointAppAtChaosPostgres, reserveFreePort, startChaosPostgres, type ChaosContainer } from './helpers/chaosInfra.js';
import { httpServer } from '../helpers/http.js';
import { setRedisUrl } from '../helpers/testRedis.js';
import { closeChaosApp, createChaosApp, redisPortsOf } from './helpers/chaosApp.js';
import { assertInstrumented, instrumentLifecycleHooks } from './helpers/bootHangDiagnostic.js';

/**
 * `GET /health` is the orchestrator LIVENESS probe. Kubernetes' default
 * `timeoutSeconds` is 1, so anything at or above a second is already a failed
 * probe in production. 500ms leaves room for CI jitter while still failing hard
 * if the request ever waits on a Redis round-trip (the smallest Redis bound in
 * svc is the 1.5s readiness deadline, so a regression cannot squeeze under it).
 */
const LIVENESS_BUDGET_MS = 500;

describe('chaos: svc boots with Redis unreachable', () => {
  let pg: ChaosContainer;
  let app: INestApplication;
  let deadRedisPort: number;

  beforeAll(async () => {
    pg = await startChaosPostgres();
    pointAppAtChaosPostgres(pg);

    // A port we reserve and then deliberately do NOT listen on: connects are
    // refused instantly, which is the "Redis is gone" signal ioredis reacts to.
    deadRedisPort = await reserveFreePort();
    setRedisUrl(process.env, `redis://127.0.0.1:${deadRedisPort}`);

    // app.module.ts reads DB_*/REDIS_URL at MODULE-EVALUATION time (inside the
    // TypeOrmModule.forRoot argument objects), so it must not be imported until
    // the env above is in place — hence the dynamic import.
    const { AppModule } = await import('../../src/app.module.js');
    const { Test } = await import('@nestjs/testing');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    // createChaosApp mirrors main.ts's global pipeline and calls listen(0) —
    // the RES-SVC-2 regression was specifically that the PORT never got bound,
    // and `init()` alone would not have caught it.
    app = await createChaosApp(moduleRef);
  });

  afterAll(async () => {
    try {
      await closeChaosApp(app);
    } finally {
      await pg?.stop();
    }
  });

  it('has no client that goes to another Redis than the dead one', () => {
    expect(redisPortsOf(app)).toEqual([deadRedisPort]);
  });

  it('binds an HTTP port even though Redis is unreachable', () => {
    const addr = httpServer(app).address();
    expect(addr).not.toBeNull();
    expect(typeof addr === 'object' && addr !== null ? addr.port : 0).toBeGreaterThan(0);
  });

  it('answers GET /health in well under a second (liveness never touches Redis)', async () => {
    // Two probes: the first can pay one-off lazy costs (route resolution, first
    // ioredis reconnect storm); the SECOND is the steady-state measurement, and
    // is the one held to the budget.
    await request(httpServer(app)).get('/health').expect(200);

    const startedAt = Date.now();
    const res = await request(httpServer(app)).get('/health');
    const elapsedMs = Date.now() - startedAt;

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(elapsedMs).toBeLessThan(LIVENESS_BUDGET_MS);
  });

  it('answers GET /health/ready with 200 and names redis as degraded', async () => {
    const res = await request(httpServer(app)).get('/health/ready');

    expect(res.status).toBe(200);
    const body = res.body as { status: string; bootComplete: boolean; reasons: string[]; degraded: string[]; dependencies: Record<string, { status: string; critical: boolean }> };
    expect(body.status).toBe('ready');
    expect(body.bootComplete).toBe(true);
    expect(body.reasons).toEqual([]);
    expect(body.degraded.join(' | ')).toMatch(/redis/i);
    expect(body.dependencies.redis).toMatchObject({ status: 'down', critical: false });
  });

  it('bounds the readiness probe rather than hanging on the Redis round-trip', async () => {
    // READINESS_REDIS_TIMEOUT_MS is 300 ms; anything beyond ~3s means the bound
    // was removed and the probe is waiting on ioredis' offline queue again.
    const startedAt = Date.now();
    await request(httpServer(app)).get('/health/ready').expect(200);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  /**
   * The direct form of the RES-SVC-2 assertion, on an app with NOTHING stubbed.
   *
   * `beforeAll`'s app already proves boot completes, but it is built by a helper
   * and could in principle be given a shortcut later. This one is deliberately
   * plain: import AppModule, init it, and require that it finishes.
   *
   * It has caught real regressions twice. RES-SVC-2 bounded two `XGROUP CREATE`
   * awaits; this tier then found two MORE unbounded Redis awaits in lifecycle
   * hooks that Nest runs inside `app.init()` —
   * `RateLimitAlertSubscriberService.onModuleInit` (`subscribe`) and
   * `TriggerPollScheduler.onApplicationBootstrap` (`getRepeatableJobs`). Both
   * were fixed in `a70926e3`. The failure mode they produced is the nastiest
   * kind: no crash, no log, just a port that never binds — so a pod restarted
   * during a Redis outage never comes back and there is nothing to alert on.
   *
   * The bound is what gives the test teeth: every Redis await on the boot path
   * is capped at 5-15s, so 60s is generous for a real boot and still nowhere
   * near an unbounded one, which does not finish at all.
   */
  it('completes app.init() with NOTHING stubbed — no unbounded Redis await on the boot path', async () => {
    const { AppModule } = await import('../../src/app.module.js');
    const { Test } = await import('@nestjs/testing');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    // Instrument BEFORE init so a hang names the hook responsible instead of
    // just reporting that init() never returned. compile() is what instantiates
    // the providers, so this is the earliest point the graph exists to wrap.
    const tracker = instrumentLifecycleHooks(moduleRef);
    // Fail as a BROKEN WALK, not as a clean boot: if the container walk stops
    // finding hooks, an empty "still running" report would read as evidence the
    // hang is elsewhere.
    assertInstrumented(tracker);

    const plain = moduleRef.createNestApplication();

    const NEVER = Symbol('init-did-not-settle');
    const startedAt = Date.now();
    const settled = await Promise.race([plain.init().then(() => 'resolved' as const), new Promise<symbol>((resolve) => setTimeout(() => resolve(NEVER), 60_000))]);
    const elapsedMs = Date.now() - startedAt;

    // On a hang, assert against the diagnostic's report rather than the opaque
    // sentinel, so the failure output names the offending hook.
    expect(settled === NEVER ? tracker.reportPending() : 'resolved').toBe('resolved');
    expect(elapsedMs).toBeLessThan(60_000);

    // Bounded close: shutdown hooks talk to the same dead Redis (see closeChaosApp).
    await closeChaosApp(plain);
  }, 180_000);
});
