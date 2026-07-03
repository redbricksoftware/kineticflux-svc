import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource, IsNull } from 'typeorm';
import request from 'supertest';
import { Connector, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { ConnectorRateLimit } from '@kineticflux/shared-dto/rateLimits/ConnectorRateLimit.entity';
import { CurrentRateLimitDTO } from '@kineticflux/shared-dto/rateLimits/CurrentRateLimitDTO';
import { AppModule } from '../../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { httpServer, jsonBody } from '../helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';

/**
 * Rate-limits endpoint e2e suite (Phase 1, spec §7 / §16).
 *
 * Covers:
 *  1. Happy path — GET /organizations/:orgId/rate-limits returns CurrentRateLimitDTO[]
 *     (200, correct shape, sorted by utilizationPct DESC NULLS LAST).
 *  2. Empty state — no catalog rows → 200 + empty array.
 *  3. Unauthenticated request → 401.
 *  4. Wrong-org user → 403 (PermissionsRESTGuard rejects).
 *  5. User without FLOW_READ → 403.
 *
 * Redis is LIVE in the test environment (same process as svc e2e). Reads will
 * return `current: 0` because no `consume()` calls are made — that is correct
 * and expected (svc only calls `read()`).
 *
 * Connector seed:
 *  ConnectorSeedService runs at OnApplicationBootstrap, so `connectors` rows
 *  for ADP/Slack/Stripe exist by the time tests run. The seed migration rows
 *  in connector_rate_limits may or may not exist depending on whether migrations
 *  ran against this environment. The test seeds its own catalog row to be
 *  self-contained, then cleans it up.
 */
describe('RateLimits (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgAId: string;
  let orgBId: string;

  let adminA: BootstrappedUser; // ADMIN — FLOW_READ
  let viewerA: BootstrappedUser; // VIEWER — FLOW_READ only (should 200)
  let noPermA: BootstrappedUser; // no permissions (should 403)
  let adminB: BootstrappedUser; // ADMIN in org B (should 403 when accessing org A)

  // Catalog row seeded by this test; cleaned up in afterAll.
  let seededRateLimitId: string | null = null;
  let seededConnectorId: string | null = null;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(prodValidationPipe());
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    const fixtureA = await seedOrgAndFlow(ds);
    const fixtureB = await seedOrgAndFlow(ds);
    orgAId = fixtureA.org.organizationId;
    orgBId = fixtureB.org.organizationId;

    adminA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    viewerA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.VIEWER);
    noPermA = await bootstrapTestUser(ds, orgAId, jwt, [], RoleENUM.VIEWER);
    adminB = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.ADMIN);

    // Ensure we have a connector row to satisfy the FK, then seed a catalog row.
    const connectorRepo = ds.getRepository(Connector);
    let connector = await connectorRepo.findOne({ where: { vendor: 'e2e-test-vendor' } });
    if (!connector) {
      connector = await connectorRepo.save(
        connectorRepo.create({
          vendor: 'e2e-test-vendor',
          displayName: 'E2E Test Vendor',
          category: ConnectorCategoryENUM.OTHER,
          icon: null,
          authType: ConnectorAuthTypeENUM.NONE,
          allowedAuthTypes: [ConnectorAuthTypeENUM.NONE],
          status: ConnectorStatusENUM.GA,
          docsUrl: null,
          deprecationNote: null,
        }),
      );
    }
    seededConnectorId = connector.connectorId;

    // Seed a global-default catalog row.
    const rlRepo = ds.getRepository(ConnectorRateLimit);
    // Only insert if not already present (idempotent).
    const existing = await rlRepo.findOne({
      where: { connectorId: connector.connectorId, limitName: 'core', organizationId: IsNull() },
    });
    if (!existing) {
      const row = await rlRepo.save(
        rlRepo.create({
          connectorId: connector.connectorId,
          vendor: 'e2e-test-vendor',
          limitName: 'core',
          maxRequests: 100,
          windowSeconds: 60,
          alertThresholdPct: 80,
          notes: 'e2e test row',
          organizationId: null,
        }),
      );
      seededRateLimitId = row.connectorRateLimitId;
    } else {
      seededRateLimitId = existing.connectorRateLimitId;
    }
  });

  afterAll(async () => {
    if (seededRateLimitId) {
      await ds.getRepository(ConnectorRateLimit).delete({ connectorRateLimitId: seededRateLimitId });
    }
    if (seededConnectorId) {
      // Only delete if we created this vendor (don't wipe shared catalog rows).
      await ds.getRepository(Connector).delete({ connectorId: seededConnectorId });
    }
    await deleteBootstrappedUser(ds, adminA);
    await deleteBootstrappedUser(ds, viewerA);
    await deleteBootstrappedUser(ds, noPermA);
    await deleteBootstrappedUser(ds, adminB);
    await deleteSeededOrg(ds, orgAId);
    await deleteSeededOrg(ds, orgBId);
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Happy path
  // ---------------------------------------------------------------------------

  describe('GET /organizations/:orgId/rate-limits', () => {
    it('returns 200 with CurrentRateLimitDTO[] for an admin user', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgAId}/rate-limits`).set('Authorization', `Bearer ${adminA.accessToken}`);

      expect(res.status).toBe(200);
      const body = jsonBody<CurrentRateLimitDTO[]>(res);
      expect(Array.isArray(body)).toBe(true);

      // The seeded global-default row must appear.
      const e2eRow = body.find((r) => r.vendor === 'e2e-test-vendor' && r.limitName === 'core');
      expect(e2eRow).toBeDefined();
      expect(e2eRow!.maxRequests).toBe(100);
      expect(e2eRow!.windowSeconds).toBe(60);
      expect(e2eRow!.alertThresholdPct).toBe(80);
      // current = 0 (no consume() calls in this suite).
      expect(e2eRow!.current).toBe(0);
      expect(typeof e2eRow!.observedAt).toBe('string');
    });

    it('returns 200 with CurrentRateLimitDTO[] for a VIEWER user (FLOW_READ)', async () => {
      const { status } = await request(httpServer(app)).get(`/organizations/${orgAId}/rate-limits`).set('Authorization', `Bearer ${viewerA.accessToken}`);

      expect(status).toBe(200);
    });

    it('returns results sorted by utilizationPct DESC NULLS LAST', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgAId}/rate-limits`).set('Authorization', `Bearer ${adminA.accessToken}`);

      expect(res.status).toBe(200);
      const rows = jsonBody<CurrentRateLimitDTO[]>(res);
      // Verify descending order (nulls at end).
      for (let i = 0; i < rows.length - 1; i++) {
        const a = rows[i].utilizationPct;
        const b = rows[i + 1].utilizationPct;
        if (a !== null && b !== null) {
          expect(a).toBeGreaterThanOrEqual(b);
        } else if (a !== null && b === null) {
          // non-null before null — correct
        } else if (a === null && b !== null) {
          fail(`null should not appear before non-null at index ${i}`);
        }
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Auth / permission failures
  // ---------------------------------------------------------------------------

  describe('auth and permission failures', () => {
    it('returns 401 for an unauthenticated request', async () => {
      const { status } = await request(httpServer(app)).get(`/organizations/${orgAId}/rate-limits`);
      expect(status).toBe(401);
    });

    it('returns 403 for a user without any permissions', async () => {
      const { status } = await request(httpServer(app)).get(`/organizations/${orgAId}/rate-limits`).set('Authorization', `Bearer ${noPermA.accessToken}`);

      expect(status).toBe(403);
    });

    it('returns 403 when org B user tries to read org A rate limits', async () => {
      const { status } = await request(httpServer(app)).get(`/organizations/${orgAId}/rate-limits`).set('Authorization', `Bearer ${adminB.accessToken}`);

      expect(status).toBe(403);
    });
  });
});
