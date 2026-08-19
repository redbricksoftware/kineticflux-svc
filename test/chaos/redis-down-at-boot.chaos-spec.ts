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
 *    → asserted by `GET /health/ready` answering 503 with a redis reason.
 *
 * Postgres is a real container this spec starts; Redis is a port nothing is
 * listening on, so every connect is refused immediately.
 */
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { pointAppAtChaosPostgres, reserveFreePort, startChaosPostgres, type ChaosContainer } from './helpers/chaosInfra.js';
import { httpServer } from '../helpers/http.js';
import { closeChaosApp, createChaosApp, neutralizeBootBlockers } from './helpers/chaosApp.js';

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
    process.env.REDIS_URL = `redis://127.0.0.1:${deadRedisPort}`;

    // app.module.ts reads DB_*/REDIS_URL at MODULE-EVALUATION time (inside the
    // TypeOrmModule.forRoot argument objects), so it must not be imported until
    // the env above is in place — hence the dynamic import.
    const { AppModule } = await import('../../src/app.module.js');
    const { Test } = await import('@nestjs/testing');
    const { RateLimitAlertSubscriberService } = await import('../../src/alerts/services/rateLimitAlert.subscriber.service.js');
    const { TriggerPollScheduler } = await import('../../src/triggers/services/triggerPollScheduler.service.js');

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    // Step past two live svc defects, pinned by the GAP test at the bottom of
    // this file: each awaits an UNBOUNDED Redis operation in a lifecycle hook,
    // so with Redis unreachable `app.init()` never returns and the port is never
    // bound. Everything else here is about what svc does ONCE it is up, and all
    // of that coverage would be lost if boot could not complete at all. Only the
    // blocking hook is replaced — the services stay otherwise real, and neither
    // is reached by any assertion here (this file visits only /health and
    // /health/ready).
    // DELETE THIS CALL when the two awaits are bounded.
    neutralizeBootBlockers(moduleRef, [
      [RateLimitAlertSubscriberService, 'onModuleInit'],
      [TriggerPollScheduler, 'onApplicationBootstrap'],
    ]);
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

  it('answers GET /health/ready with 503 and names redis as the reason', async () => {
    const res = await request(httpServer(app)).get('/health/ready');

    expect(res.status).toBe(503);
    const body = res.body as { status: string; bootComplete: boolean; reasons: string[]; dependencies: Record<string, { status: string; critical: boolean }> };
    expect(body.status).toBe('not_ready');
    // Boot COMPLETED — the pod is alive and merely unfit to serve. That
    // distinction is the entire point of splitting readiness from liveness.
    expect(body.bootComplete).toBe(true);
    expect(body.reasons.join(' | ')).toMatch(/redis/i);
    expect(body.dependencies.redis).toMatchObject({ status: 'down', critical: true });
  });

  it('bounds the readiness probe rather than hanging on the Redis round-trip', async () => {
    // READINESS_STATE_TIMEOUT_MS is 1.5s; anything beyond ~3s means the bound
    // was removed and the probe is waiting on ioredis' offline queue again.
    const startedAt = Date.now();
    await request(httpServer(app)).get('/health/ready').expect(503);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  /**
   * GAP PIN — the audit's #1 failure mode is STILL LIVE, via a hook RES-SVC-2
   * did not cover.
   *
   * RES-SVC-2 bounded the two `XGROUP CREATE` awaits in
   * `RunEventsConsumerService` / `StreamToPubSubBridge`, which were the known
   * boot blockers. TWO MORE were missed:
   *
   *   1. src/alerts/services/rateLimitAlert.subscriber.service.ts (onModuleInit)
   *        await this.subscriber.subscribe(RATE_LIMIT_ALERT_CHANNEL)
   *   2. src/triggers/services/triggerPollScheduler.service.ts
   *      (onApplicationBootstrap -> reconcileRepeatableJobs)
   *        await this.pollQueue.getRepeatableJobs()
   *
   * Same mechanism in both: `maxRetriesPerRequest: null` with no `commandTimeout`
   * means the command sits in ioredis' offline queue and its promise NEVER
   * settles — so the `try/catch` each one is wrapped in is dead code, the same
   * "fail-open that catches a rejection which never arrives" the audit
   * catalogued. Nest runs `onModuleInit` AND `onApplicationBootstrap` inside
   * `app.init()`, before `listen()` binds the port, so a pod restarted during a
   * Redis outage never binds and logs nothing.
   *
   * Verified exhaustive: with every one of the 1402 instantiated lifecycle hooks
   * raced against a deadline and allowed to continue past it, exactly these two
   * exceeded it and `init()` then resolved. There is no third.
   *
   * Boots a SECOND app WITHOUT the override to observe it directly. Runs last so
   * the migration chain is already applied by the boot in `beforeAll` — two
   * DataSources racing `migrationsRun` on one database would be a flake, and
   * TypeORM takes no advisory lock.
   *
   * WHEN THIS GOES RED the defect is fixed: delete this test AND the
   * `overrideProvider` in `beforeAll`, and the rest of the file then covers the
   * real boot path.
   */
  it('GAP: app.init() never completes — two unbounded Redis awaits still block boot', async () => {
    const { AppModule } = await import('../../src/app.module.js');
    const { Test } = await import('@nestjs/testing');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const hung = moduleRef.createNestApplication();

    const NEVER = Symbol('init-did-not-settle');
    const settled = await Promise.race([
      hung.init().then(
        () => 'resolved',
        () => 'rejected',
      ),
      new Promise<symbol>((resolve) => setTimeout(() => resolve(NEVER), 45_000)),
    ]);

    // Not "it was slow" — it does not finish AT ALL. 45s is ~9x the longest
    // bound anywhere on the boot path (the 5s XGROUP deadline), so this cannot
    // be a slow-machine artefact.
    expect(settled).toBe(NEVER);

    // Deliberately NOT awaiting `hung.close()`: shutdown hooks on a
    // never-initialised app would wait on the same dead Redis. The suite's
    // `forceExit` reaps the handles, and the container is removed in `afterAll`.
    void hung.close().catch(() => undefined);
  }, 120_000);
});
