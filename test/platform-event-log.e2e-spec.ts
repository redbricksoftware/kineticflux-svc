/**
 * e2e: /platform/event-log — cross-org read, RBAC, too-broad query, redaction
 *
 * Covers:
 *  1. Platform admin can read events from multiple orgs (cross-org visibility).
 *  2. Org-scoped admin receives 403.
 *  3. A >24h window with no filters receives 400 (REFINE_QUERY_TOO_BROAD).
 *  4. Sensitive keys in event payloads are stripped before storage.
 *
 * Pattern mirrors platform.e2e-spec.ts and platform-audit.e2e-spec.ts:
 *  - seedMultiOrg provides the standard 3-org fixture + platform/org admin tokens.
 *  - bootstrapPlatformUser mints a fresh platform-admin user with explicit perms.
 *  - PlatformAdminGuard requires a DB-level RoleMembership (organizationId IS NULL),
 *    so we create that row for any hand-minted platform admin.
 *
 * Event seeding strategy:
 *  PlatformEventLogService.record() is called directly to write rows synchronously.
 *  This is more reliable than bus.emit + async listener in the e2e environment
 *  because EventEmitter2 wildcard async listeners have no guaranteed flush boundary.
 *  The listener pipeline (emit → listener → record) is covered by the listener
 *  unit spec (platformEventLog.listener.spec.ts).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { PermissionENUM, Role, RoleENUM, RoleMembership, User } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { PlatformEventLogService } from '../src/platform/services/platformEventLog.service.js';
import { bootstrapPlatformUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedMultiOrg, type SeededMultiOrg } from './helpers/seedMultiOrg.js';
import { httpServer, jsonBody } from './helpers/http.js';

describe('Platform event-log (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let eventLogSvc: PlatformEventLogService;
  let seeded: SeededMultiOrg;

  /** Platform admin minted fresh for this suite — carries PLATFORM_ADMIN perm + DB membership. */
  let platformAdmin: BootstrappedUser;
  let platformMembership: RoleMembership;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = module.createNestApplication();
    // ValidationPipe mirrors production setup so DTO decorators enforce @Min/@Max etc.
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = module.get(DataSource);
    jwt = module.get(JwtService);
    eventLogSvc = module.get(PlatformEventLogService);

    seeded = await seedMultiOrg(ds, jwt);

    // Mint a fresh platform admin user for this suite.
    platformAdmin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN]);

    // PlatformAdminGuard does a DB lookup for a platform-level RoleMembership
    // (organizationId IS NULL). Create the row so the guard passes.
    const platformRole = await ds.getRepository(Role).findOneOrFail({ where: { roleENUM: RoleENUM.PLATFORM_ADMIN } });
    platformMembership = await ds.getRepository(RoleMembership).save(
      ds.getRepository(RoleMembership).create({
        userId: platformAdmin.user.userId,
        organizationId: undefined,
        roleId: platformRole.roleId,
        isActive: true,
      }),
    );
  });

  afterAll(async () => {
    // Clean up our fresh platform admin's membership + user.
    if (platformMembership?.roleMembershipId) {
      await ds.getRepository(RoleMembership).delete({ roleMembershipId: platformMembership.roleMembershipId });
    }
    if (platformAdmin?.user?.userId) {
      await ds.getRepository(User).delete({ userId: platformAdmin.user.userId });
    }

    // Clean up any event log rows inserted by this suite.
    await ds.query(`DELETE FROM platform_event_logs WHERE "eventName" IN ('e2e.crossorg', 'e2e.redaction')`);

    await seeded.cleanup();
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Test 1: cross-org visibility for platform admin
  // ---------------------------------------------------------------------------

  describe('GET /platform/event-log — cross-org visibility', () => {
    it('lists events from across orgs for a platform admin', async () => {
      const org1Id = seeded.orgs[0].organizationId;
      const org2Id = seeded.orgs[1].organizationId;

      // Write events directly via the service so they land in DB synchronously.
      await eventLogSvc.record({
        eventName: 'e2e.crossorg',
        organizationId: org1Id,
        actorUserId: platformAdmin.user.userId,
        payload: { org: 'one' },
        occurredAt: new Date(),
      });
      await eventLogSvc.record({
        eventName: 'e2e.crossorg',
        organizationId: org2Id,
        actorUserId: platformAdmin.user.userId,
        payload: { org: 'two' },
        occurredAt: new Date(),
      });

      const res = await request(httpServer(app)).get('/platform/event-log').query({ eventName: 'e2e.crossorg' }).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const body = jsonBody<{ items: { organizationId: string }[]; nextCursor?: unknown }>(res);
      expect(Array.isArray(body.items)).toBe(true);
      expect(body).toHaveProperty('nextCursor');

      const orgIds: string[] = body.items.map((i) => i.organizationId);
      expect(orgIds).toContain(org1Id);
      expect(orgIds).toContain(org2Id);
    });
  });

  // ---------------------------------------------------------------------------
  // Test 2: 403 for org-scoped admin
  // ---------------------------------------------------------------------------

  describe('GET /platform/event-log — RBAC', () => {
    it('403s for an org-scoped admin', async () => {
      await request(httpServer(app)).get('/platform/event-log').set('Authorization', `Bearer ${seeded.orgAdmin.accessToken}`).expect(403);
    });

    it('401s with no auth header', async () => {
      await request(httpServer(app)).get('/platform/event-log').expect(401);
    });
  });

  // ---------------------------------------------------------------------------
  // Test 3: 400 on too-broad query (>24h window, no filters)
  // ---------------------------------------------------------------------------

  describe('GET /platform/event-log — too-broad query guard', () => {
    it('400s when since/until span > 24 h and no narrowing filter is provided', async () => {
      await request(httpServer(app))
        .get('/platform/event-log')
        .query({
          since: '2026-04-01T00:00:00Z',
          until: '2026-05-18T00:00:00Z',
        })
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(400);
    });

    it('200s when the same wide window has an organizationId filter', async () => {
      const res = await request(httpServer(app))
        .get('/platform/event-log')
        .query({
          since: '2026-04-01T00:00:00Z',
          until: '2026-05-18T00:00:00Z',
          organizationId: seeded.orgs[0].organizationId,
        })
        .set('Authorization', `Bearer ${platformAdmin.accessToken}`)
        .expect(200);

      expect(Array.isArray(jsonBody<{ items: unknown[] }>(res).items)).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Test 4: redaction strips sensitive keys
  // ---------------------------------------------------------------------------

  describe('GET /platform/event-log — redaction', () => {
    it('strips known sensitive keys from stored event payloads', async () => {
      // Record an event with sensitive keys. The redaction pipeline
      // (platformEventLogRedaction.ts defaultRedact) replaces any key matching
      // SENSITIVE_KEY with '[redacted]' before storage.
      await eventLogSvc.record({
        eventName: 'e2e.redaction',
        organizationId: null,
        actorUserId: null,
        payload: {
          ok: 'visible',
          password: 'shouldnotappear',
          apiKey: 'alsoshouldnotappear',
        },
        occurredAt: new Date(),
      });

      const res = await request(httpServer(app)).get('/platform/event-log').query({ eventName: 'e2e.redaction' }).set('Authorization', `Bearer ${platformAdmin.accessToken}`).expect(200);

      const responseBody = jsonBody<{ items: unknown[] }>(res);
      expect(Array.isArray(responseBody.items)).toBe(true);
      expect(responseBody.items.length).toBeGreaterThan(0);

      const serialized = JSON.stringify(responseBody);
      expect(serialized).not.toContain('shouldnotappear');
      expect(serialized).not.toContain('alsoshouldnotappear');

      // The non-sensitive key must still be present.
      expect(serialized).toContain('visible');
    });
  });
});
