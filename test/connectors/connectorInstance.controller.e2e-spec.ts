import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { Connector, ConnectorInstance, PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { ConnectorAuthTypeENUM, ConnectorCategoryENUM, ConnectorStatusENUM } from '@kineticflux/shared-dto';
import { AppModule } from '../../src/app.module';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from '../helpers/authBootstrap';
import { seedOrgAndFlow, deleteSeededOrg } from '../helpers/seedFixtures';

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
  let adminA: BootstrappedUser;    // ADMIN — CONNECTOR_MANAGE + FLOW_READ
  let memberA: BootstrappedUser;   // FLOW_READ only — cannot manage connectors
  let adminB: BootstrappedUser;    // ADMIN in org B

  // The catalog connector to bind instances against
  let catalogConnectorId: string;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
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
      const res = await request(app.getHttpServer())
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'E2E System Instance' })
        .expect(201);

      expect(res.body.connectorInstanceId).toBeDefined();
      expect(res.body.name).toBe('E2E System Instance');
      expect(res.body.organizationId).toBe(orgAId);
      expect(res.body.enabled).toBe(true);
      instanceId = res.body.connectorInstanceId;
    });

    it('lists instances and returns the created one', async () => {
      const res = await request(app.getHttpServer())
        .get(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      const found = (res.body as any[]).find((i) => i.connectorInstanceId === instanceId);
      expect(found).toBeDefined();
    });

    it('fetches a single instance by id', async () => {
      const res = await request(app.getHttpServer())
        .get(`/organizations/${orgAId}/connectors/${instanceId}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(200);

      expect(res.body.connectorInstanceId).toBe(instanceId);
    });

    it('patches the instance (disable)', async () => {
      const res = await request(app.getHttpServer())
        .patch(`/organizations/${orgAId}/connectors/${instanceId}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ enabled: false })
        .expect(200);

      expect(res.body.enabled).toBe(false);
    });

    it('deletes the instance and returns 204', async () => {
      await request(app.getHttpServer())
        .delete(`/organizations/${orgAId}/connectors/${instanceId}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(204);
    });

    it('returns 404 after deletion', async () => {
      await request(app.getHttpServer())
        .get(`/organizations/${orgAId}/connectors/${instanceId}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(404);
    });
  });

  // ─── 2. RBAC: member (FLOW_READ only) gets 403 on writes ────────────────
  describe('RBAC: FLOW_READ-only member cannot manage instances', () => {
    it('GET list returns 200 for a FLOW_READ user', async () => {
      await request(app.getHttpServer())
        .get(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .expect(200);
    });

    it('POST create returns 403 for a user without CONNECTOR_MANAGE', async () => {
      await request(app.getHttpServer())
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'Should Fail' })
        .expect(403);
    });

    it('PATCH returns 403 for a user without CONNECTOR_MANAGE', async () => {
      // We need an existing instance — create one as admin first
      const createRes = await request(app.getHttpServer())
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'RBAC Target' })
        .expect(201);

      const id = createRes.body.connectorInstanceId as string;

      await request(app.getHttpServer())
        .patch(`/organizations/${orgAId}/connectors/${id}`)
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .send({ enabled: false })
        .expect(403);

      // Cleanup
      await request(app.getHttpServer())
        .delete(`/organizations/${orgAId}/connectors/${id}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(204);
    });

    it('DELETE returns 403 for a user without CONNECTOR_MANAGE', async () => {
      const createRes = await request(app.getHttpServer())
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'DELETE RBAC Target' })
        .expect(201);

      const id = createRes.body.connectorInstanceId as string;

      await request(app.getHttpServer())
        .delete(`/organizations/${orgAId}/connectors/${id}`)
        .set('Authorization', `Bearer ${memberA.accessToken}`)
        .expect(403);

      // Cleanup
      await request(app.getHttpServer())
        .delete(`/organizations/${orgAId}/connectors/${id}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(204);
    });
  });

  // ─── 3. Org isolation ────────────────────────────────────────────────────
  describe('org isolation: org-B admin cannot see org-A instances', () => {
    let orgAInstanceId: string;

    beforeAll(async () => {
      const res = await request(app.getHttpServer())
        .post(`/organizations/${orgAId}/connectors`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .send({ connectorId: catalogConnectorId, name: 'Org Isolation Target' })
        .expect(201);
      orgAInstanceId = res.body.connectorInstanceId;
    });

    afterAll(async () => {
      await request(app.getHttpServer())
        .delete(`/organizations/${orgAId}/connectors/${orgAInstanceId}`)
        .set('Authorization', `Bearer ${adminA.accessToken}`)
        .expect(204);
    });

    it('org-B list does not contain org-A instances', async () => {
      const res = await request(app.getHttpServer())
        .get(`/organizations/${orgBId}/connectors`)
        .set('Authorization', `Bearer ${adminB.accessToken}`)
        .expect(200);

      const ids = (res.body as any[]).map((i) => i.connectorInstanceId);
      expect(ids).not.toContain(orgAInstanceId);
    });

    it('GET org-B instance by org-A id returns 403 or 404', async () => {
      // Using org-B token to access org-A's resource path should be denied
      await request(app.getHttpServer())
        .get(`/organizations/${orgAId}/connectors/${orgAInstanceId}`)
        .set('Authorization', `Bearer ${adminB.accessToken}`)
        .expect((res) => {
          expect([403, 404]).toContain(res.status);
        });
    });
  });

  // ─── 4. Unauthenticated requests ─────────────────────────────────────────
  describe('unauthenticated requests return 401', () => {
    it('GET list without token returns 401', async () => {
      await request(app.getHttpServer())
        .get(`/organizations/${orgAId}/connectors`)
        .expect(401);
    });

    it('POST create without token returns 401', async () => {
      await request(app.getHttpServer())
        .post(`/organizations/${orgAId}/connectors`)
        .send({ connectorId: catalogConnectorId, name: 'No Auth' })
        .expect(401);
    });
  });
});
