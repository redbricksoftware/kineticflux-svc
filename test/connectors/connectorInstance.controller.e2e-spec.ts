import { INestApplication } from '@nestjs/common';
import { prodValidationPipe } from '../helpers/validationPipe.js';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Connector, ConnectorInstance, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorEnvironmentENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module.js';
import { AddDocusignOauth2AuthType1781430000000 } from '../../src/migrations/1781430000000-AddDocusignOauth2AuthType.js';
import { MIGRATIONS } from '../../src/migrations/index.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures.js';
import { jsonBody, httpServer } from '../helpers/http.js';

// ─── Response body shape returned by the connector-instance endpoints ────────
interface ConnectorInstanceBody {
  connectorInstanceId: string;
  name: string;
  organizationId: string;
  enabled: boolean;
}

/**
 * ConnectorInstance controller e2e tests.
 *
 * Covers:
 * 1. Happy-path CRUD walk: create → list → get → patch → delete
 * 2. RBAC: user with FLOW_READ can list/get; cannot create/update/delete (403)
 * 3. Org isolation: org-B user cannot see org-A instances (404)
 * 4. Unauthenticated request returns 401
 */
describe('ConnectorInstance CRUD (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;

  let orgAId: string;
  let orgBId: string;
  let adminA: BootstrappedUser; // ADMIN — CONNECTOR_MANAGE + FLOW_READ
  let memberA: BootstrappedUser; // FLOW_READ only — cannot manage connectors
  let adminB: BootstrappedUser; // ADMIN in org B

  // The catalog connector to bind instances against
  let catalogConnectorId: string;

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

    adminA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.CONNECTOR_MANAGE], RoleENUM.ADMIN);
    memberA = await bootstrapTestUser(ds, orgAId, jwt, [PermissionENUM.FLOW_READ], RoleENUM.MEMBER);
    adminB = await bootstrapTestUser(ds, orgBId, jwt, [PermissionENUM.FLOW_READ, PermissionENUM.CONNECTOR_MANAGE], RoleENUM.ADMIN);

    // Ensure catalog has at least one connector (seed runs at bootstrap)
    const connectorRepo = ds.getRepository(Connector);
    let connector = await connectorRepo.findOne({ where: { vendor: 'system' } });
    if (!connector) {
      connector = await connectorRepo.save(
        connectorRepo.create({
          vendor: 'system',
          displayName: 'System (built-in)',
          category: ConnectorCategoryENUM.OTHER,
          icon: 'cog',
          authType: ConnectorAuthTypeENUM.NONE,
          status: ConnectorStatusENUM.GA,
          docsUrl: null,
          deprecationNote: null,
        }),
      );
    }
    catalogConnectorId = connector.connectorId;
  });

  afterAll(async () => {
    // Clean up any instances created by tests
    const instanceRepo = ds.getRepository(ConnectorInstance);
    await instanceRepo.delete({ organizationId: orgAId });
    await instanceRepo.delete({ organizationId: orgBId });

    await deleteBootstrappedUser(ds, adminA);
    await deleteBootstrappedUser(ds, memberA);
    await deleteBootstrappedUser(ds, adminB);
    await deleteSeededOrg(ds, orgAId);
    await deleteSeededOrg(ds, orgBId);
    await app.close();
  });

  // ─── 1. Happy-path CRUD walk ────────────────────────────────────────────
  describe('happy path: create → list → get → patch → delete', () => {
    let instanceId: string;

    it('creates a connector instance and returns 201', async () => {
      const res = await request(httpServer(app))
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'E2E System Instance', environment: ConnectorEnvironmentENUM.PRODUCTION })
        .expect(201);

      const body = jsonBody<ConnectorInstanceBody>(res);
      expect(body.connectorInstanceId).toBeDefined();
      expect(body.name).toBe('E2E System Instance');
      expect(body.organizationId).toBe(orgAId);
      expect(body.enabled).toBe(true);
      instanceId = body.connectorInstanceId;
    });

    it('lists instances and returns the created one', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgAId}/connectors`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(200);

      const rows = jsonBody<ConnectorInstanceBody[]>(res);
      expect(Array.isArray(rows)).toBe(true);
      const found = rows.find((i) => i.connectorInstanceId === instanceId);
      expect(found).toBeDefined();
    });

    it('fetches a single instance by id', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgAId}/connectors/${instanceId}`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(200);

      expect(jsonBody<ConnectorInstanceBody>(res).connectorInstanceId).toBe(instanceId);
    });

    it('patches the instance (disable)', async () => {
      const res = await request(httpServer(app)).patch(`/organizations/${orgAId}/connectors/${instanceId}`).set('Authorization', `Bearer ${adminA.accessToken}`).send({ enabled: false }).expect(200);

      expect(jsonBody<ConnectorInstanceBody>(res).enabled).toBe(false);
    });

    it('deletes the instance and returns 204', async () => {
      await request(httpServer(app)).delete(`/organizations/${orgAId}/connectors/${instanceId}`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(204);
    });

    it('returns 404 after deletion', async () => {
      await request(httpServer(app)).get(`/organizations/${orgAId}/connectors/${instanceId}`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(404);
    });
  });

  // ─── 2. RBAC: member (FLOW_READ only) gets 403 on writes ────────────────
  describe('RBAC: FLOW_READ-only member cannot manage instances', () => {
    it('GET list returns 200 for a FLOW_READ user', async () => {
      await request(httpServer(app)).get(`/organizations/${orgAId}/connectors`).set('Authorization', `Bearer ${memberA.accessToken}`).expect(200);
    });

    it('POST create returns 403 for a user without CONNECTOR_MANAGE', async () => {
      await request(httpServer(app))
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'Should Fail', environment: ConnectorEnvironmentENUM.PRODUCTION })
        .expect(403);
    });

    it('only who manages connectors starts the sign-in with DocuSign (runner-060-03)', async () => {
      const before = { ...process.env };
      Object.assign(process.env, { DOCUSIGN_OAUTH_CLIENT_ID: 'key-1', DOCUSIGN_OAUTH_CLIENT_SECRET: 'secret-1', DOCUSIGN_OAUTH_STATE_SECRET: 's'.repeat(64), DOCUSIGN_OAUTH_REDIRECT_URI: 'https://kineticflux.test/connectors/docusign/oauth/callback' });
      try {
        const start = (orgId: string, token?: string) => {
          const call = request(httpServer(app)).post(`/organizations/${orgId}/connectors/docusign/oauth/start`);
          return token ? call.set('Authorization', `Bearer ${token}`) : call;
        };
        await start(orgAId).expect(401);
        await start(orgAId, memberA.accessToken).expect(403);
        await start(orgBId, adminA.accessToken).expect(403);
        const { authorizeUrl } = jsonBody<{ authorizeUrl: string }>(await start(orgAId, adminA.accessToken).expect(200));
        expect(new URL(authorizeUrl).pathname).toBe('/oauth/auth');
      } finally {
        process.env = before;
      }
    });

    it('PATCH returns 403 for a user without CONNECTOR_MANAGE', async () => {
      // We need an existing instance — create one as admin first
      const createRes = await request(httpServer(app))
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'RBAC Target', environment: ConnectorEnvironmentENUM.PRODUCTION })
        .expect(201);

      const id = jsonBody<ConnectorInstanceBody>(createRes).connectorInstanceId;

      await request(httpServer(app)).patch(`/organizations/${orgAId}/connectors/${id}`).set('Authorization', `Bearer ${memberA.accessToken}`).send({ enabled: false }).expect(403);

      // Cleanup
      await request(httpServer(app)).delete(`/organizations/${orgAId}/connectors/${id}`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(204);
    });

    it('DELETE returns 403 for a user without CONNECTOR_MANAGE', async () => {
      const createRes = await request(httpServer(app))
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'DELETE RBAC Target', environment: ConnectorEnvironmentENUM.PRODUCTION })
        .expect(201);

      const id = jsonBody<ConnectorInstanceBody>(createRes).connectorInstanceId;

      await request(httpServer(app)).delete(`/organizations/${orgAId}/connectors/${id}`).set('Authorization', `Bearer ${memberA.accessToken}`).expect(403);

      // Cleanup
      await request(httpServer(app)).delete(`/organizations/${orgAId}/connectors/${id}`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(204);
    });
  });

  // ─── 3. Org isolation ────────────────────────────────────────────────────
  describe('org isolation: org-B admin cannot see org-A instances', () => {
    let orgAInstanceId: string;

    beforeAll(async () => {
      const res = await request(httpServer(app))
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'Org Isolation Target', environment: ConnectorEnvironmentENUM.PRODUCTION })
        .expect(201);
      orgAInstanceId = jsonBody<ConnectorInstanceBody>(res).connectorInstanceId;
    });

    afterAll(async () => {
      await request(httpServer(app)).delete(`/organizations/${orgAId}/connectors/${orgAInstanceId}`).set('Authorization', `Bearer ${adminA.accessToken}`).expect(204);
    });

    it('org-B list does not contain org-A instances', async () => {
      const res = await request(httpServer(app)).get(`/organizations/${orgBId}/connectors`).set('Authorization', `Bearer ${adminB.accessToken}`).expect(200);

      const ids = jsonBody<ConnectorInstanceBody[]>(res).map((i) => i.connectorInstanceId);
      expect(ids).not.toContain(orgAInstanceId);
    });

    it('GET org-B instance by org-A id returns 403 or 404', async () => {
      // Using org-B token to access org-A's resource path should be denied
      await request(httpServer(app))
        .get(`/organizations/${orgAId}/connectors/${orgAInstanceId}`)
        .set('Authorization', `Bearer ${adminB.accessToken}`)
        .expect((res) => {
          expect([403, 404]).toContain(res.status);
        });
    });
  });

  it('the migrations give the database every auth type that a connector can have', async () => {
    const [{ names }] = await ds.query<[{ names: string[] }]>(`SELECT enum_range(NULL::public.connectors_authtype_enum)::text[] AS names`);
    expect(Object.values(ConnectorAuthTypeENUM).filter((type) => !names.includes(type))).toEqual([]);
    expect(MIGRATIONS).toContain(AddDocusignOauth2AuthType1781430000000);
  });

  it('gives the connections of a connector that got a second auth type the one they had (runner-060-03)', async () => {
    const instances = ds.getRepository(ConnectorInstance);
    const made = async (vendor: string) => {
      const { connectorId } = await ds.getRepository(Connector).findOneByOrFail({ vendor });
      return (await instances.save({ organizationId: orgAId, connectorId, name: `old ${vendor}`, enabled: true })).connectorInstanceId;
    };
    const [docusign, monday, system] = [await made('docusign'), await made('monday'), await made('system')];
    const queryRunner = ds.createQueryRunner();
    try {
      await new AddDocusignOauth2AuthType1781430000000().up(queryRunner);
    } finally {
      await queryRunner.release();
    }
    const typeOf = async (connectorInstanceId: string) => (await instances.findOneByOrFail({ connectorInstanceId, organizationId: orgAId })).authType;
    expect([await typeOf(docusign), await typeOf(monday), await typeOf(system)]).toEqual(['API_KEY', 'API_KEY', null]);
  });

  // ─── 4. Unauthenticated requests ─────────────────────────────────────────
  describe('unauthenticated requests return 401', () => {
    it('GET list without token returns 401', async () => {
      await request(httpServer(app)).get(`/organizations/${orgAId}/connectors`).expect(401);
    });

    it('POST create without token returns 401', async () => {
      await request(httpServer(app)).post(`/organizations/${orgAId}/connectors`).send({ connectorId: catalogConnectorId, name: 'No Auth', environment: ConnectorEnvironmentENUM.PRODUCTION }).expect(401);
    });
  });
});
