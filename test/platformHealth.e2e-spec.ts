// svc/test/platformHealth.e2e-spec.ts
/**
 * Platform Health Board e2e — snapshot endpoint + transition debounce
 *
 * Covers:
 *  1. 401 with no auth header → auth guard fires.
 *  2. 403 for a non-platform-admin user (org-scoped JWT, no DB membership).
 *  3. After runOnce() with fake probe "up" → entity appears with status "up".
 *  4. Two consecutive runOnce() calls with fake probe "down" → entity flips to
 *     "down", a platform_health_transition row is written, and recentTransitions
 *     in the snapshot response contains the flip.
 *
 * Auth pattern mirrors platform-event-log.e2e-spec.ts:
 *  - bootstrapPlatformUser  → JWT with organizationId: null + PLATFORM_ADMIN perm.
 *  - A DB-level RoleMembership (organizationId IS NULL) is required by
 *    PlatformAdminGuard in addition to the JWT permission.
 *  - bootstrapTestUser is used for the non-admin (403) case.
 *
 * Poller leader lock:
 *  - runOnce() acquires kf:health:poller-leader via SET NX PX 12000.
 *  - Between calls we flush the lock directly via the Redis client so that
 *    each runOnce() completes a full probe cycle.
 *
 * Cron interference:
 *  - The cron job "platform-health-poller" fires every 10 s. We delete it from
 *    the SchedulerRegistry in beforeAll so it cannot race our manual runOnce().
 *
 * Fake probe:
 *  - We override HealthProbeRegistry with a single "fake-entity" probe whose
 *    status is driven by a mutable ref. No real external services are touched.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Redis } from 'ioredis';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { HEALTH_REDIS_TOKEN } from '../src/platform/health/healthRedis.provider.js';
import { HealthProbeRegistry } from '../src/platform/health/probes/healthProbeRegistry.js';
import { HealthPollerService } from '../src/platform/health/services/healthPoller.service.js';
import type { HealthProbe } from '../src/platform/health/probes/healthProbe.interface.js';
import { bootstrapPlatformUser, bootstrapTestUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { jsonBody, httpServer } from './helpers/http.js';

// RedisLeaderLockService.keyFor() prefixes with 'kf:leaderlock:' and the service
// passes name 'health:poller-leader', so the actual Redis key is the full path below.
const LOCK_KEY = 'kf:leaderlock:health:poller-leader';
const FAKE_ENTITY_ID = 'fake-entity-e2e';

// Minimal shape of the GET /platform/health snapshot response the assertions read.
interface HealthSnapshot {
  entities: Array<{ id: string; status: string }>;
  recentTransitions: Array<{ entityId: string; fromStatus: string; toStatus: string }>;
}

describe('/platform/health (e2e)', () => {
  let app: INestApplication;
  let module: TestingModule;
  let ds: DataSource;
  let jwt: JwtService;
  let redis: Redis;
  let poller: HealthPollerService;
  let seeded: SeededMultiOrg;

  /** Platform admin — carries PLATFORM_ADMIN JWT perm + DB platform membership. */
  let platformAdmin: BootstrappedUser;
  let platformMembership: RoleMembership;

  /** Non-admin — org-scoped user with no platform role. */
  let orgScopedUser: BootstrappedUser;

  // Mutable probe status ref — tests flip this to control probe output.
  const probeStatus = { current: 'up' as 'up' | 'down' };

  const fakeProbe: HealthProbe = {
    id: FAKE_ENTITY_ID,
    kind: 'service',
    displayName: 'Fake E2E Entity',
    probe: () => Promise.resolve({ status: probeStatus.current }),
  };

  beforeAll(async () => {
    module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(HealthProbeRegistry)
      .useValue(new HealthProbeRegistry([fakeProbe]))
      .compile();

    app = module.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    redis = module.get<Redis>(HEALTH_REDIS_TOKEN);
    poller = module.get(HealthPollerService);

    // Suppress the real 10-second cron so it can't race our manual runOnce() calls.
    try {
      const schedulerRegistry = module.get(SchedulerRegistry);
      schedulerRegistry.deleteCronJob('platform-health-poller');
    } catch {
      // cron may not have registered yet; safe to ignore
    }

    // Seed standard multi-org fixture (gives us an org-scoped admin for 403 test).
    seeded = await seedMultiOrg(ds, jwt);

    // Mint a fresh platform admin with PLATFORM_ADMIN JWT permission.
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

    // Org-scoped user (ADMIN role in org #1) — no platform membership → 403.
    orgScopedUser = await bootstrapTestUser(ds, seeded.orgs[0].organizationId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);

    // Clean any state left by prior runs of this suite.
    await ds.query(`DELETE FROM platform_health_transitions WHERE "entityId" = $1`, [FAKE_ENTITY_ID]);
    await redis.hdel('kf:health:state', FAKE_ENTITY_ID);
    await redis.del(LOCK_KEY);
  });

  afterAll(async () => {
    // Clean up DB rows created by this suite.
    await ds.query(`DELETE FROM platform_health_transitions WHERE "entityId" = $1`, [FAKE_ENTITY_ID]);
    await redis.hdel('kf:health:state', FAKE_ENTITY_ID);
    await redis.del(LOCK_KEY);

    if (platformMembership?.roleMembershipId) {
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
    }
    if (platformAdmin?.user?.userId) {
      await ds.getRepository(User).delete({ userId: platformAdmin.user.userId });
    }
    if (orgScopedUser?.roleMembershipId) {
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: orgScopedUser.roleMembershipId });
    }
    if (orgScopedUser?.user?.userId) {
      await ds.getRepository(User).delete({ userId: orgScopedUser.user.userId });
    }

    await seeded.cleanup();
    await app.close();
  });

  // Helper: release the distributed lock between runOnce() calls.
  async function releaseLock(): Promise<void> {
    await redis.del(LOCK_KEY);
  }

  // ---------------------------------------------------------------------------
  // Auth guard assertions
  // ---------------------------------------------------------------------------

  describe('GET /platform/health — auth enforcement', () => {
    it('returns 401 with no Authorization header', async () => {
      await request(httpServer(app)).get('/platform/health').expect(401);
    });

    it('returns 403 for an org-scoped user with no platform role', async () => {
      await request(httpServer(app)).get('/platform/health').set('Authorization', `Bearer ${orgScopedUser.accessToken}`).expect(403);
    });
  });

  // ---------------------------------------------------------------------------
  // Snapshot + transition flip
  // ---------------------------------------------------------------------------

  describe('GET /platform/health — snapshot with fake probe', () => {
    it('fake-entity is present with status "up" after one successful runOnce()', async () => {
      probeStatus.current = 'up';
      await releaseLock();
      await poller.runOnce(); // unknown → up

      const res = await request(httpServer(app)).get('/platform/health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<HealthSnapshot>(res);
      expect(body).toHaveProperty('entities');
      expect(body).toHaveProperty('recentTransitions');

      const entity = body.entities.find((e) => e.id === FAKE_ENTITY_ID);
      expect(entity).toBeDefined();
      expect(entity?.status).toBe('up');
    });

    it('first failure is absorbed (still "up" after one down probe)', async () => {
      probeStatus.current = 'down';
      await releaseLock();
      await poller.runOnce(); // first failure — debounce absorbs

      const res = await request(httpServer(app)).get('/platform/health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const entity = jsonBody<HealthSnapshot>(res).entities.find((e) => e.id === FAKE_ENTITY_ID);
      expect(entity).toBeDefined();
      expect(entity?.status).toBe('up'); // not flipped yet
    });

    it('second consecutive failure flips entity to "down" and writes a transition row', async () => {
      probeStatus.current = 'down';
      await releaseLock();
      await poller.runOnce(); // second failure → flip

      const res = await request(httpServer(app)).get('/platform/health').set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<HealthSnapshot>(res);
      // Entity status must be "down".
      const entity = body.entities.find((e) => e.id === FAKE_ENTITY_ID);
      expect(entity).toBeDefined();
      expect(entity?.status).toBe('down');

      // recentTransitions must contain the up→down flip.
      const flip = body.recentTransitions.find((t) => t.entityId === FAKE_ENTITY_ID && t.fromStatus === 'up' && t.toStatus === 'down');
      expect(flip).toBeDefined();

      // Verify the row also landed in Postgres.
      const rows = await ds.query<unknown[]>(`SELECT * FROM platform_health_transitions WHERE "entityId" = $1 AND "fromStatus" = 'up' AND "toStatus" = 'down'`, [FAKE_ENTITY_ID]);
      expect(rows.length).toBeGreaterThanOrEqual(1);
    });
  });
});
