// svc/test/platform-queue-health.e2e-spec.ts
/**
 * Platform Queue Health e2e — snapshot endpoint
 *
 * Covers:
 *  1. 401 with no auth header.
 *  2. 200 with valid platform-admin JWT — asserts:
 *       - queues array contains 'runs-default' with wait >= 3
 *       - workers array contains both seeded heartbeat IDs
 *       - host-A worker (with stale heartbeatAt) has state 'wedged'
 *       - wedgedCount === 1
 *       - recentFailures contains the seeded FAILED run
 *
 * Auth pattern mirrors platformHealth.e2e-spec.ts:
 *  - bootstrapPlatformUser → JWT with organizationId: null + PLATFORM_ADMIN perm.
 *  - PlatformAdminGuard requires a DB-level RoleMembership (organizationId IS NULL).
 *  - seedMultiOrg provides org + flow rows needed for FlowRun FKs.
 *
 * State setup:
 *  - Redis: flushdb() at start to avoid cross-test pollution.
 *  - BullMQ: drain 'runs-default', then enqueue 3 jobs.
 *  - Two heartbeat keys written directly to Redis.
 *  - One RUNNING FlowRun with stale heartbeatAt (owned by worker host-A).
 *  - One FAILED FlowRun with error.class set.
 *
 * QUEUE_HEALTH_WEDGE_THRESHOLD_SECONDS defaults to 120 s in the module.
 * We write a heartbeatAt that is 5 minutes old — well past threshold.
 *
 * Per memory feedback_e2e-flowrun-direct-insert: use repository.save()
 * for all FlowRun inserts to avoid BullMQ worker races.
 *
 * Per memory feedback_jest-db-name-import-time: DB_NAME must be set to
 * svc_test before this module resolves (done via the test:e2e npm script).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import { DataSource, Repository } from 'typeorm';
import request from 'supertest';
import { Redis } from 'ioredis';
import { FlowRun, Role, RoleENUM, RoleMembership, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, User, PermissionENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { HEALTH_REDIS_TOKEN } from '../src/platform/health/healthRedis.provider.js';
import { QUEUE_HEALTH_SNAPSHOT_REDIS_KEY } from '../src/platform/queue-health/queueHealth.constants.js';
import { bootstrapPlatformUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { httpServer, jsonBody } from './helpers/http.js';
import type { FlowGraph } from '@kineticflux/shared-dto';
import type { QueueHealthSnapshotDTO } from '@kineticflux/shared-dto/health/queueHealth.dto';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const EMPTY_GRAPH: FlowGraph = { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } };

// Worker IDs injected as heartbeat keys.
// The probe strips 'kf:health:worker:' prefix to get workerId.
const WORKER_A_ID = 'host-A-100-1700000000000';
const WORKER_B_ID = 'host-B-200-1700000000001';
const HB_KEY_A = `kf:health:worker:${WORKER_A_ID}`;
const HB_KEY_B = `kf:health:worker:${WORKER_B_ID}`;

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('GET /platform/queue-health (e2e)', () => {
  let app: INestApplication;
  let module: TestingModule;
  let ds: DataSource;
  let jwt: JwtService;
  let redis: Redis;
  let queue: Queue;
  let runsRepo: Repository<FlowRun>;

  let seeded: SeededMultiOrg;
  let platformAdmin: BootstrappedUser;
  let platformMembership: RoleMembership;

  // IDs of rows created by this suite (for cleanup).
  let failedRunId: string | undefined;

  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    redis = module.get<Redis>(HEALTH_REDIS_TOKEN);
    queue = module.get<Queue>(getQueueToken('runs-default'));
    runsRepo = module.get<Repository<FlowRun>>(getRepositoryToken(FlowRun));

    // Seed standard multi-org fixture — provides org + flow FKs for FlowRuns.
    seeded = await seedMultiOrg(ds, jwt);

    // Mint a platform admin with the required JWT permission.
    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);

    // PlatformAdminGuard requires a DB-level RoleMembership (organizationId IS NULL).
    const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformAdmin.user.userId,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );

    // -----------------------------------------------------------------------
    // State setup
    // -----------------------------------------------------------------------

    // svc-39-F1: delete only this suite's known keys (NOT flushdb — that wipes
    // the entire shared Redis logical DB, destroying BullMQ queues, cron-leader
    // locks, and run-event streams owned by other suites running concurrently).
    await redis.del(HB_KEY_A, HB_KEY_B);

    // Drain any leftover jobs from prior runs.
    await queue.drain();

    // 1. Enqueue 3 jobs into runs-default.
    await queue.add('run-execution', { flowRunId: 'fr-e2e-1' });
    await queue.add('run-execution', { flowRunId: 'fr-e2e-2' });
    await queue.add('run-execution', { flowRunId: 'fr-e2e-3' });

    // 2. Write two worker heartbeats.
    //
    // SVC-TEST-001 (2026-07-02): the real worker heartbeats every 15s and
    // refreshes a 30s TTL key (runner worker-cli.js ttlSeconds:30), so 'EX 30'
    // mirrors production for realism — but this test writes the key ONCE,
    // nothing refreshes it, and the rest of beforeAll (seedMultiOrg,
    // bootstrapPlatformUser, RoleMembership, queue drain/add, FlowRun seeds)
    // plus the it() blocks all run before the key is read. That easily exceeds
    // 30s under CI load (this suite only ever ran on workflow_dispatch before
    // e2e was gated onto every push — the flake was never exposed until then),
    // expiring the key before the assertions read it. A generous TTL here only
    // needs to survive test setup + assertions, not match the production
    // constant — the suite tests the wedge-detection/aggregation logic, not
    // the TTL value itself.
    const HEARTBEAT_TEST_TTL_SECONDS = 300;
    const now = Date.now();
    const hbA = JSON.stringify({ startedAt: new Date(now - 60_000).toISOString(), version: '1.0.0', pid: 100, queue: 'runs-default' });
    const hbB = JSON.stringify({ startedAt: new Date(now - 30_000).toISOString(), version: '1.0.0', pid: 200, queue: 'runs-high' });
    await redis.set(HB_KEY_A, hbA, 'EX', HEARTBEAT_TEST_TTL_SECONDS);
    await redis.set(HB_KEY_B, hbB, 'EX', HEARTBEAT_TEST_TTL_SECONDS);

    // 3. Seed a RUNNING FlowRun owned by worker A with a stale heartbeatAt
    //    (5 minutes old → well past the 120 s wedge threshold).
    const org1Id = seeded.orgs[0].organizationId;
    const flowId1 = seeded.flowsByOrg[org1Id][0];

    await runsRepo.save(
      runsRepo.create({
        organizationId: org1Id,
        flowId: flowId1,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: EMPTY_GRAPH,
        workerId: WORKER_A_ID,
        startedAt: new Date(now - 6 * 60 * 1000),
        heartbeatAt: new Date(now - 5 * 60 * 1000),
        error: null,
        finishedAt: null,
        parentFlowRunId: null,
        triggerId: null,
        actorUserId: null,
        result: null,
        vertexConfigHashes: null,
        seedOutputs: null,
        timeoutSeconds: null,
        enqueueNonce: null,
        targetVertexId: null,
      }),
    );

    // 4. Seed a FAILED FlowRun with error.class so recentFailures picks it up.
    const failedRun = await runsRepo.save(
      runsRepo.create({
        organizationId: org1Id,
        flowId: flowId1,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 3,
        autoRetry: false,
        inputs: {},
        flowSnapshot: EMPTY_GRAPH,
        workerId: null,
        startedAt: new Date(now - 10 * 60 * 1000),
        finishedAt: new Date(now - 9 * 60 * 1000),
        heartbeatAt: null,
        error: { class: 'RateLimitError', message: 'too many requests' },
        parentFlowRunId: null,
        triggerId: null,
        actorUserId: null,
        result: null,
        vertexConfigHashes: null,
        seedOutputs: null,
        timeoutSeconds: null,
        enqueueNonce: null,
        targetVertexId: null,
      }),
    );
    failedRunId = failedRun.flowRunId;

    // The endpoint serves the snapshot that the poller caches in Redis for up to
    // 60 s, so it can still hold one from this app's first tick or from the suite
    // that ran before this one. Drop it, so that the requests below see the data
    // seeded above.
    await redis.del(QUEUE_HEALTH_SNAPSHOT_REDIS_KEY);
  });

  afterAll(async () => {
    // ROBUST TEARDOWN (e2e-flake hardening): every ref here is assigned inside a
    // heavy `beforeAll` (full-app boot). If that hook is slow enough to trip the
    // jest hook timeout, it aborts part-way and these refs can be undefined —
    // the old unguarded `redis.del(...)` then threw a *second* error in afterAll,
    // compounding the failure and, worse, leaving the half-booted DataSource's
    // pg pool alive past env teardown ("require after Jest env torn down"), which
    // corrupts the reused jest worker and cascades a load-failure into the NEXT
    // suite. Guard each step and ALWAYS close the app so the pool is released.
    try {
      await redis?.del(HB_KEY_A, HB_KEY_B);
    } catch {
      /* best-effort */
    }
    try {
      await queue?.drain();
    } catch {
      /* best-effort */
    }
    try {
      // Delete FlowRuns created by this suite (org-scoped delete covers both).
      for (const org of seeded?.orgs ?? []) {
        await ds?.getRepository(FlowRun).delete({ organizationId: org.organizationId });
      }
      // Clean platform admin membership + user.
      if (platformMembership?.roleMembershipId) {
        await ds?.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
      }
      if (platformAdmin?.user?.userId) {
        await ds?.getRepository(User).delete({ userId: platformAdmin.user.userId });
      }
      await seeded?.cleanup();
    } catch {
      /* best-effort */
    }
    // Always close the app LAST so the TypeORM pool + Redis/BullMQ handles are
    // released even when the body above threw or beforeAll aborted mid-boot.
    await app?.close();
  });

  // ---------------------------------------------------------------------------
  // 401 — unauthenticated
  // ---------------------------------------------------------------------------

  it('returns 401 with no Authorization header', async () => {
    await request(httpServer(app)).get('/platform/queue-health').expect(401);
  });

  // ---------------------------------------------------------------------------
  // 200 — full snapshot assertions
  // ---------------------------------------------------------------------------

  describe('GET /platform/queue-health — snapshot content', () => {
    it('returns 200 with a valid platform-admin JWT', async () => {
      const res = await request(httpServer(app)).get('/platform/queue-health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<QueueHealthSnapshotDTO>(res);
      expect(body).toHaveProperty('queues');
      expect(body).toHaveProperty('workers');
      expect(body).toHaveProperty('wedgedCount');
      expect(body).toHaveProperty('recentFailures');
      expect(body).toHaveProperty('generatedAt');
    });

    it('runs-default queue has wait >= 3 after enqueueing 3 jobs', async () => {
      const res = await request(httpServer(app)).get('/platform/queue-health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const defaultQueue = jsonBody<QueueHealthSnapshotDTO>(res).queues.find((q) => q.name === 'runs-default');
      expect(defaultQueue).toBeDefined();
      expect(defaultQueue?.wait).toBeGreaterThanOrEqual(3);
    });

    it('workers array contains both seeded heartbeat IDs', async () => {
      const res = await request(httpServer(app)).get('/platform/queue-health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const workerIds: string[] = jsonBody<QueueHealthSnapshotDTO>(res)
        .workers.map((w) => w.workerId)
        .sort();
      expect(workerIds).toContain(WORKER_A_ID);
      expect(workerIds).toContain(WORKER_B_ID);
    });

    it('host-A worker has state "wedged" due to stale heartbeatAt', async () => {
      const res = await request(httpServer(app)).get('/platform/queue-health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const workerA = jsonBody<QueueHealthSnapshotDTO>(res).workers.find((w) => w.workerId === WORKER_A_ID);
      expect(workerA).toBeDefined();
      expect(workerA?.state).toBe('wedged');
    });

    it('wedgedCount equals 1 (only host-A is wedged)', async () => {
      const res = await request(httpServer(app)).get('/platform/queue-health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      expect(jsonBody<QueueHealthSnapshotDTO>(res).wedgedCount).toBe(1);
    });

    it('recentFailures contains the seeded FAILED run', async () => {
      const res = await request(httpServer(app)).get('/platform/queue-health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      expect(failedRunId).toBeDefined();
      const match = jsonBody<QueueHealthSnapshotDTO>(res).recentFailures.find((f) => f.flowRunId === failedRunId);
      expect(match).toBeDefined();
    });
  });
});
