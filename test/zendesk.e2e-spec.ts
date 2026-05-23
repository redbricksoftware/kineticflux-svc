/**
 * Zendesk connector svc e2e tests.
 *
 * Covers the full install → callback → list → refresh → resolve → cross-org
 * isolation surface:
 *
 *   1.  install redirect — GET /organizations/:orgId/connectors/zendesk/install
 *   2.  install rejects bad subdomain
 *   3.  callback creates installation — GET /connectors/zendesk/callback
 *   4.  callback rejects tampered state
 *   5.  callback rejects expired state
 *   6.  list returns paginated envelope — GET /organizations/:orgId/connectors/zendesk/installations
 *   7.  internal refresh requires SVC_INTERNAL_TOKEN
 *   8.  internal resolve requires SVC_INTERNAL_TOKEN
 *   9.  cross-org isolation — org-B user cannot see org-A installation
 *
 * Fetch calls to Zendesk OAuth endpoints are intercepted by nock v14 (which
 * patches native globalThis.fetch at the Node.js http/https level).
 *
 * DB: kineticflux_svc_test (set via NODE_ENV=test DB_NAME=kineticflux_svc_test
 * on the Jest invocation — see memory: feedback_jest-db-name-import-time).
 */

import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import nock from 'nock';
import { PermissionENUM, RoleENUM, SecretAccessLog } from '@kineticflux/shared-dto';
import { ZendeskInstallation } from '@kineticflux/shared-dto/dist/connectors/zendesk-installation.entity';
import { AppModule } from '../src/app.module';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures';
import { signState, verifyState } from '../src/connectors/zendesk/zendesk-oauth-helpers';
import { ZendeskInstallationsService } from '../src/connectors/zendesk/zendesk-installations.service';

// ─── Constants ────────────────────────────────────────────────────────────────

const HMAC_SECRET = 'e2e-oauth-state-hmac-secret-32xx';
const INTERNAL_TOKEN = 'e2e-zendesk-internal-token-32xxx';
const SVC_PUBLIC_URL = 'http://localhost:3000';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeFreshState(
  organizationId: string,
  opts: { subdomain?: string; returnTo?: string; iatOffset?: number } = {},
): string {
  const now = Math.floor(Date.now() / 1000);
  return signState(
    {
      organizationId,
      subdomain: opts.subdomain ?? 'acme',
      returnTo: opts.returnTo ?? '/settings',
      nonce: 'e2e-nonce',
      iat: now + (opts.iatOffset ?? 0),
    },
    HMAC_SECRET,
  );
}

function mockZendeskTokenExchange(subdomain: string, response: object): nock.Scope {
  return nock(`https://${subdomain}.zendesk.com`).post('/oauth/tokens').reply(200, response);
}

// ─── Suite ────────────────────────────────────────────────────────────────────

describe('Zendesk connector (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let fixtureA: SeededFixture;
  let fixtureB: SeededFixture;
  let adminA: BootstrappedUser;  // CONNECTOR_MANAGE in org A
  let adminB: BootstrappedUser;  // CONNECTOR_MANAGE in org B
  let readerA: BootstrappedUser; // CONNECTOR_READ only in org A (no MANAGE)

  beforeAll(async () => {
    // Set env vars required by ZendeskModule providers.
    process.env.OAUTH_STATE_HMAC_SECRET = HMAC_SECRET;
    process.env.SVC_PUBLIC_URL = SVC_PUBLIC_URL;
    process.env.ZENDESK_CLIENT_ID = 'e2e-client-id';
    process.env.ZENDESK_CLIENT_SECRET = 'e2e-client-secret';
    process.env.SVC_INTERNAL_TOKEN = INTERNAL_TOKEN;

    // Block outbound network except localhost (nock intercepts zendesk.com calls).
    nock.disableNetConnect();
    nock.enableNetConnect((host) => host.includes('127.0.0.1') || host.includes('localhost'));

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    fixtureA = await seedOrgAndFlow(ds);
    fixtureB = await seedOrgAndFlow(ds);

    adminA = await bootstrapTestUser(
      ds,
      fixtureA.org.organizationId,
      jwt,
      [PermissionENUM.CONNECTOR_MANAGE],
      RoleENUM.ADMIN,
    );
    adminB = await bootstrapTestUser(
      ds,
      fixtureB.org.organizationId,
      jwt,
      [PermissionENUM.CONNECTOR_MANAGE],
      RoleENUM.ADMIN,
    );
    // Reader has CONNECTOR_READ but not CONNECTOR_MANAGE (403 on manage routes).
    // The guard checks CONNECTOR_MANAGE for list, so readerA gets 403 on list too.
    readerA = await bootstrapTestUser(
      ds,
      fixtureA.org.organizationId,
      jwt,
      [PermissionENUM.FLOW_READ],
      RoleENUM.MEMBER,
    );
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();

    const orgAId = fixtureA?.org?.organizationId;
    const orgBId = fixtureB?.org?.organizationId;

    // zendesk_installations has RESTRICT FKs on secret_refs, so delete them
    // before the org teardown (which deletes SecretRefs).
    // secret_access_logs references organizations directly — delete before org.
    if (orgAId) {
      await ds.getRepository(ZendeskInstallation).delete({ organizationId: orgAId });
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgAId });
    }
    if (orgBId) {
      await ds.getRepository(ZendeskInstallation).delete({ organizationId: orgBId });
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgBId });
    }

    if (adminA) await deleteBootstrappedUser(ds, adminA);
    if (adminB) await deleteBootstrappedUser(ds, adminB);
    if (readerA) await deleteBootstrappedUser(ds, readerA);
    if (fixtureA) await deleteSeededOrg(ds, fixtureA.org.organizationId);
    if (fixtureB) await deleteSeededOrg(ds, fixtureB.org.organizationId);

    await app?.close();
  });

  afterEach(() => {
    nock.cleanAll();
    jest.clearAllMocks();
  });

  // ─── 1. install redirect ───────────────────────────────────────────────────

  describe('GET /organizations/:orgId/connectors/zendesk/install', () => {
    it('redirects to acme.zendesk.com/oauth/authorizations/new with a valid state param', async () => {
      const orgId = fixtureA.org.organizationId;
      const res = await request(app.getHttpServer())
        .get(`/organizations/${orgId}/connectors/zendesk/install`)
        .query({ subdomain: 'acme', returnTo: '/settings' })
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .redirects(0)
        .expect(302);

      const location = res.headers['location'] as string;
      expect(location).toContain('acme.zendesk.com/oauth/authorizations/new');
      expect(location).toContain('state=');

      // Verify the state token is verifiable under the test HMAC secret.
      const url = new URL(location);
      const stateToken = url.searchParams.get('state');
      expect(stateToken).toBeTruthy();

      // verifyState is statically imported at the top of this file.
      const claims = verifyState(stateToken!, HMAC_SECRET, {
        maxAgeSec: 600,
        now: Math.floor(Date.now() / 1000),
      });
      expect(claims.subdomain).toBe('acme');
      expect(claims.organizationId).toBe(orgId);
      expect(claims.returnTo).toBe('/settings');
    });

    it('returns 401 when unauthenticated', async () => {
      await request(app.getHttpServer())
        .get(`/organizations/${fixtureA.org.organizationId}/connectors/zendesk/install`)
        .query({ subdomain: 'acme' })
        .expect(401);
    });

    it('returns 403 when user lacks CONNECTOR_MANAGE', async () => {
      await request(app.getHttpServer())
        .get(`/organizations/${fixtureA.org.organizationId}/connectors/zendesk/install`)
        .query({ subdomain: 'acme' })
        .set('Authorization', `Bearer ${readerA.accessToken}`)
        .expect(403);
    });
  });

  // ─── 2. install rejects bad subdomain ─────────────────────────────────────

  describe('GET /organizations/:orgId/connectors/zendesk/install — bad subdomain', () => {
    it('returns 400 for subdomain containing dots (acme.evil.com)', async () => {
      await request(app.getHttpServer())
        .get(`/organizations/${fixtureA.org.organizationId}/connectors/zendesk/install`)
        .query({ subdomain: 'acme.evil.com', returnTo: '/settings' })
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .redirects(0)
        .expect(400);
    });

    it('returns 400 for subdomain starting with a hyphen', async () => {
      await request(app.getHttpServer())
        .get(`/organizations/${fixtureA.org.organizationId}/connectors/zendesk/install`)
        .query({ subdomain: '-bad', returnTo: '/settings' })
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .redirects(0)
        .expect(400);
    });
  });

  // ─── 3. callback creates installation ─────────────────────────────────────

  describe('GET /connectors/zendesk/callback — happy path', () => {
    it('creates a ZendeskInstallation row and redirects to returnTo', async () => {
      const orgId = fixtureA.org.organizationId;
      const state = makeFreshState(orgId, { subdomain: 'acme', returnTo: '/settings' });

      mockZendeskTokenExchange('acme', {
        access_token: 'at-e2e-access',
        refresh_token: 'rt-e2e-refresh',
        token_type: 'bearer',
        scope: 'read write',
        expires_in: 3600,
      });

      const res = await request(app.getHttpServer())
        .get('/connectors/zendesk/callback')
        .query({ code: 'fake-auth-code', state })
        .redirects(0)
        .expect(302);

      expect(res.headers['location']).toBe('/settings');

      // Verify the DB row was created.
      const row = await ds.getRepository(ZendeskInstallation).findOne({
        where: { organizationId: orgId, subdomain: 'acme' },
      });
      expect(row).not.toBeNull();
      expect(row!.subdomain).toBe('acme');
      expect(row!.organizationId).toBe(orgId);
      expect(row!.scopes).toBe('read write');
      expect(row!.accessTokenRefId).toBeTruthy();
      expect(row!.refreshTokenRefId).toBeTruthy();
    });
  });

  // ─── 4. callback rejects tampered state ───────────────────────────────────

  describe('GET /connectors/zendesk/callback — tampered state', () => {
    it('returns 400 when the last byte of the state is flipped', async () => {
      const orgId = fixtureA.org.organizationId;
      const state = makeFreshState(orgId);
      // Flip the last character of the signature portion.
      const tampered = state.slice(0, -1) + (state.endsWith('a') ? 'b' : 'a');

      const res = await request(app.getHttpServer())
        .get('/connectors/zendesk/callback')
        .query({ code: 'code', state: tampered })
        .redirects(0);

      expect(res.status).toBe(400);
    });
  });

  // ─── 5. callback rejects expired state ────────────────────────────────────

  describe('GET /connectors/zendesk/callback — expired state', () => {
    it('returns 400 when iat is 11 minutes ago', async () => {
      const orgId = fixtureA.org.organizationId;
      // iat 11 minutes ago — exceeds the 10-minute STATE_MAX_AGE_SEC.
      const state = makeFreshState(orgId, { iatOffset: -(11 * 60) });

      const res = await request(app.getHttpServer())
        .get('/connectors/zendesk/callback')
        .query({ code: 'code', state })
        .redirects(0);

      expect(res.status).toBe(400);
    });
  });

  // ─── 6. list returns paginated envelope ───────────────────────────────────

  describe('GET /organizations/:orgId/connectors/zendesk/installations', () => {
    it('returns { items: [...], nextCursor: null } for an org with installations', async () => {
      const orgId = fixtureA.org.organizationId;

      const res = await request(app.getHttpServer())
        .get(`/organizations/${orgId}/connectors/zendesk/installations`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(200);

      expect(res.body).toHaveProperty('items');
      expect(res.body).toHaveProperty('nextCursor');
      expect(Array.isArray(res.body.items)).toBe(true);
      // The installation created in scenario 3 should be present.
      const ids = (res.body.items as Array<{ zendeskInstallationId: string }>).map(
        (i) => i.zendeskInstallationId,
      );
      expect(ids.length).toBeGreaterThanOrEqual(1);
    });

    it('returns 401 without a token', async () => {
      await request(app.getHttpServer())
        .get(`/organizations/${fixtureA.org.organizationId}/connectors/zendesk/installations`)
        .expect(401);
    });

    it('returns 403 without CONNECTOR_MANAGE', async () => {
      await request(app.getHttpServer())
        .get(`/organizations/${fixtureA.org.organizationId}/connectors/zendesk/installations`)
        .set('Authorization', `Bearer ${readerA.accessToken}`)
        .expect(403);
    });
  });

  // ─── 7. internal refresh requires SVC_INTERNAL_TOKEN ──────────────────────

  describe('POST /internal/connectors/zendesk/refresh', () => {
    it('returns 401 without SVC_INTERNAL_TOKEN', async () => {
      await request(app.getHttpServer())
        .post('/internal/connectors/zendesk/refresh')
        .send({ installationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
        .expect(401);
    });

    it('returns 401 with a wrong bearer token', async () => {
      await request(app.getHttpServer())
        .post('/internal/connectors/zendesk/refresh')
        .set('Authorization', 'Bearer wrong-token')
        .send({ installationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
        .expect(401);
    });

    it('refreshes the installation and returns { accessToken } — mocks the Zendesk token endpoint', async () => {
      // Find the installation row created in scenario 3.
      const row = await ds.getRepository(ZendeskInstallation).findOne({
        where: { organizationId: fixtureA.org.organizationId, subdomain: 'acme' },
      });
      expect(row).not.toBeNull();

      // Stub the Zendesk refresh endpoint.
      nock('https://acme.zendesk.com')
        .post('/oauth/tokens')
        .reply(200, {
          access_token: 'at-refreshed',
          token_type: 'bearer',
          scope: 'read write',
        });

      const res = await request(app.getHttpServer())
        .post('/internal/connectors/zendesk/refresh')
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .send({ installationId: row!.zendeskInstallationId })
        .expect(201);

      expect(res.body).toHaveProperty('accessToken');
      expect(typeof res.body.accessToken).toBe('string');
      expect(res.body.accessToken).toBe('at-refreshed');

      // Verify the row's accessTokenRefId was updated.
      const refreshed = await ds.getRepository(ZendeskInstallation).findOne({
        where: { zendeskInstallationId: row!.zendeskInstallationId },
      });
      expect(refreshed!.accessTokenRefId).not.toBe(row!.accessTokenRefId);
    });
  });

  // ─── 8. internal resolve requires SVC_INTERNAL_TOKEN ─────────────────────

  describe('POST /internal/connectors/zendesk/resolve', () => {
    it('returns 401 without SVC_INTERNAL_TOKEN', async () => {
      await request(app.getHttpServer())
        .post('/internal/connectors/zendesk/resolve')
        .send({ installationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })
        .expect(401);
    });

    it('returns { subdomain, accessToken } for a valid installationId with the correct bearer', async () => {
      const row = await ds.getRepository(ZendeskInstallation).findOne({
        where: { organizationId: fixtureA.org.organizationId, subdomain: 'acme' },
      });
      expect(row).not.toBeNull();

      const res = await request(app.getHttpServer())
        .post('/internal/connectors/zendesk/resolve')
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .send({ installationId: row!.zendeskInstallationId })
        .expect(201);

      expect(res.body).toHaveProperty('subdomain', 'acme');
      expect(res.body).toHaveProperty('accessToken');
      expect(typeof res.body.accessToken).toBe('string');
    });

    it('returns 404 for an unknown installationId', async () => {
      await request(app.getHttpServer())
        .post('/internal/connectors/zendesk/resolve')
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .send({ installationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })
        .expect(404);
    });
  });

  // ─── 9. cross-org isolation ────────────────────────────────────────────────

  describe('cross-org isolation', () => {
    it('org-B list does not contain org-A installations', async () => {
      const orgAId = fixtureA.org.organizationId;
      const orgBId = fixtureB.org.organizationId;

      // Confirm org-A has at least one installation.
      const orgARows = await ds.getRepository(ZendeskInstallation).find({
        where: { organizationId: orgAId },
      });
      expect(orgARows.length).toBeGreaterThanOrEqual(1);

      // org-B list must be empty and must not contain org-A entries.
      const res = await request(app.getHttpServer())
        .get(`/organizations/${orgBId}/connectors/zendesk/installations`)
        .set('Authorization', `Bearer ${adminB.accessToken}`)
        .expect(200);

      expect(Array.isArray(res.body.items)).toBe(true);
      const ids = (res.body.items as Array<{ zendeskInstallationId: string }>).map(
        (i) => i.zendeskInstallationId,
      );
      const orgAIds = orgARows.map((r) => r.zendeskInstallationId);
      for (const orgAId of orgAIds) {
        expect(ids).not.toContain(orgAId);
      }
    });

    it('org-B admin cannot delete an org-A installation (404)', async () => {
      const orgAId = fixtureA.org.organizationId;
      const orgBId = fixtureB.org.organizationId;

      const orgARow = await ds.getRepository(ZendeskInstallation).findOne({
        where: { organizationId: orgAId },
      });
      expect(orgARow).not.toBeNull();

      // Attempt to delete org-A's installation via org-B's path — org-scoped
      // deleteScoped will not find it under orgBId → 404.
      await request(app.getHttpServer())
        .delete(
          `/organizations/${orgBId}/connectors/zendesk/installations/${orgARow!.zendeskInstallationId}`,
        )
        .set('Authorization', `Bearer ${adminB.accessToken}`)
        .expect(404);
    });

    it('service.findOneScoped returns null when called with wrong orgId', async () => {
      const orgAId = fixtureA.org.organizationId;
      const orgBId = fixtureB.org.organizationId;

      const orgARow = await ds.getRepository(ZendeskInstallation).findOne({
        where: { organizationId: orgAId },
      });
      expect(orgARow).not.toBeNull();

      // Direct service call via DI — verifies the data-layer org predicate.
      // ZendeskInstallationsService is statically imported at the top of this file.
      const svc = app.get(ZendeskInstallationsService);
      const result = await svc.findOneScoped(orgARow!.zendeskInstallationId, orgBId);
      expect(result).toBeNull();
    });
  });
});
