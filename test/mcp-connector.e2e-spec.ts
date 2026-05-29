/**
 * MCP connector lifecycle e2e — catalog, credential schema, instance CRUD,
 * and internal credential resolution.
 *
 * Covers:
 *  1. MCP connector exists in the catalog after migration
 *  2. GET credential schema for vendor=mcp returns correct fields
 *  3. Instance creation with BEARER auth via credsJson
 *  4. Instance creation with NONE auth (unauthenticated server)
 *  5. Credential resolution for BEARER instance via internal endpoint
 *  6. Credential resolution for NONE instance via internal endpoint
 *  7. Internal resolve returns 401 without SVC_INTERNAL_TOKEN
 *
 * DB: svc_test (set via NODE_ENV=test DB_NAME=svc_test on the Jest invocation
 * — see memory: feedback_jest-db-name-import-time).
 *
 * Per memory feedback_e2e-flowrun-direct-insert: use repository inserts
 * directly (no BullMQ workers).
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { DataSource, Repository } from 'typeorm';
import request from 'supertest';
import {
  Connector,
  ConnectorAuthTypeENUM,
  ConnectorEnvironmentENUM,
  ConnectorInstance,
  PermissionENUM,
  RoleENUM,
  SecretAccessLog,
  SecretRef,
} from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import {
  bootstrapTestUser,
  deleteBootstrappedUser,
  type BootstrappedUser,
} from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const INTERNAL_TOKEN = 'e2e-mcp-connector-internal-token-32';

// ─── Suite ────────────────────────────────────────────────────────────────────

describe('MCP Connector (e2e)', () => {
  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let connectorRepo: Repository<Connector>;

  let fixture: SeededFixture;
  let admin: BootstrappedUser;

  /** The catalog connector row for vendor='mcp'. Resolved in beforeAll. */
  let mcpConnector: Connector;

  /** Track created ConnectorInstance ids for targeted cleanup. */
  const createdInstanceIds: string[] = [];

  beforeAll(async () => {
    process.env.SVC_INTERNAL_TOKEN = INTERNAL_TOKEN;

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    connectorRepo = ds.getRepository(Connector);

    fixture = await seedOrgAndFlow(ds);

    admin = await bootstrapTestUser(
      ds,
      fixture.org.organizationId,
      jwt,
      [PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.FLOW_READ],
      RoleENUM.ADMIN,
    );

    // Resolve the MCP catalog connector — seeded by migration.
    const row = await connectorRepo.findOne({ where: { vendor: 'mcp' } });
    if (!row) throw new Error('MCP connector not found in catalog — did the seed migration run?');
    mcpConnector = row;
  });

  afterAll(async () => {
    const orgId = fixture?.org?.organizationId;

    // Delete created connector instances first (FK child of secret_refs via RESTRICT).
    for (const id of createdInstanceIds) {
      await ds.getRepository(ConnectorInstance).delete({ connectorInstanceId: id });
    }

    // Delete SecretAccessLogs and SecretRefs created by the connector instance create path.
    if (orgId) {
      await ds.getRepository(SecretAccessLog).delete({ organizationId: orgId });
    }

    if (admin) await deleteBootstrappedUser(ds, admin);
    if (fixture) await deleteSeededOrg(ds, fixture.org.organizationId);

    await app?.close();
  });

  // ─── 1. MCP connector catalog row ──────────────────────────────────────────

  describe('catalog', () => {
    it('MCP connector exists with expected fields', () => {
      expect(mcpConnector).toBeDefined();
      expect(mcpConnector.vendor).toBe('mcp');
      expect(mcpConnector.displayName).toBeTruthy();
      // MCP supports both BEARER and NONE auth types.
      expect(mcpConnector.allowedAuthTypes).toEqual(
        expect.arrayContaining([ConnectorAuthTypeENUM.BEARER, ConnectorAuthTypeENUM.NONE]),
      );
    });
  });

  // ─── 2. Credential schema ─────────────────────────────────────────────────

  describe('GET /connectors/mcp/credential-schema', () => {
    it('returns correct credential schema for vendor=mcp', async () => {
      const res = await request(app.getHttpServer())
        .get('/connectors/mcp/credential-schema')
        .expect(200);

      expect(res.body.vendor).toBe('mcp');
      expect(res.body.testable).toBe(true);
      expect(Array.isArray(res.body.fields)).toBe(true);
      expect(res.body.fields).toHaveLength(2);

      const keys = res.body.fields.map((f: { key: string }) => f.key);
      expect(keys).toContain('serverUrl');
      expect(keys).toContain('token');

      // serverUrl is required; token is optional
      const serverUrlField = res.body.fields.find((f: { key: string }) => f.key === 'serverUrl');
      expect(serverUrlField.required).toBe(true);
      expect(serverUrlField.type).toBe('url');

      const tokenField = res.body.fields.find((f: { key: string }) => f.key === 'token');
      expect(tokenField.required).toBe(false);
      expect(tokenField.type).toBe('password');
    });
  });

  // ─── 3. Instance creation with BEARER auth ────────────────────────────────

  describe('POST /organizations/:orgId/connectors — BEARER auth', () => {
    it('creates an MCP ConnectorInstance with BEARER auth', async () => {
      const orgId = fixture.org.organizationId;

      const res = await request(app.getHttpServer())
        .post(`/organizations/${orgId}/connectors`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({
          connectorId: mcpConnector.connectorId,
          name: 'e2e-mcp-bearer',
          authType: ConnectorAuthTypeENUM.BEARER,
          credsJson: {
            serverUrl: 'https://mcp.example.com/mcp',
            token: 'e2e-test-bearer-token',
          },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        })
        .expect(201);

      expect(res.body.connectorInstanceId).toBeTruthy();
      expect(res.body.connectorVendor).toBe('mcp');
      expect(res.body.name).toBe('e2e-mcp-bearer');
      createdInstanceIds.push(res.body.connectorInstanceId);
    });
  });

  // ─── 4. Instance creation with NONE auth ──────────────────────────────────

  describe('POST /organizations/:orgId/connectors — NONE auth', () => {
    it('creates an MCP ConnectorInstance with NONE auth (no token)', async () => {
      const orgId = fixture.org.organizationId;

      const res = await request(app.getHttpServer())
        .post(`/organizations/${orgId}/connectors`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({
          connectorId: mcpConnector.connectorId,
          name: 'e2e-mcp-none',
          authType: ConnectorAuthTypeENUM.NONE,
          credsJson: {
            serverUrl: 'https://mcp-open.example.com/mcp',
          },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        })
        .expect(201);

      expect(res.body.connectorInstanceId).toBeTruthy();
      expect(res.body.connectorVendor).toBe('mcp');
      expect(res.body.name).toBe('e2e-mcp-none');
      createdInstanceIds.push(res.body.connectorInstanceId);
    });
  });

  // ─── 5. Credential resolution for BEARER instance ─────────────────────────

  describe('GET /internal/connector-instances/:id/resolved-credentials — BEARER', () => {
    it('resolves MCP credentials with vendor=mcp and authType=BEARER', async () => {
      // Find the BEARER instance created in test 3.
      const instance = await ds.getRepository(ConnectorInstance).findOne({
        where: { organizationId: fixture.org.organizationId, name: 'e2e-mcp-bearer' },
      });
      expect(instance).not.toBeNull();

      const res = await request(app.getHttpServer())
        .get(`/internal/connector-instances/${instance!.connectorInstanceId}/resolved-credentials`)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .expect(200);

      expect(res.body.vendor).toBe('mcp');
      expect(res.body.authType).toBe(ConnectorAuthTypeENUM.BEARER);
      expect(res.body.creds).toBeDefined();
      expect(res.body.creds.serverUrl).toBe('https://mcp.example.com/mcp');
      expect(res.body.creds.token).toBe('e2e-test-bearer-token');
    });
  });

  // ─── 6. Credential resolution for NONE instance ───────────────────────────

  describe('GET /internal/connector-instances/:id/resolved-credentials — NONE', () => {
    it('resolves MCP credentials with vendor=mcp and authType=NONE', async () => {
      // Find the NONE instance created in test 4.
      const instance = await ds.getRepository(ConnectorInstance).findOne({
        where: { organizationId: fixture.org.organizationId, name: 'e2e-mcp-none' },
      });
      expect(instance).not.toBeNull();

      const res = await request(app.getHttpServer())
        .get(`/internal/connector-instances/${instance!.connectorInstanceId}/resolved-credentials`)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .expect(200);

      expect(res.body.vendor).toBe('mcp');
      expect(res.body.authType).toBe(ConnectorAuthTypeENUM.NONE);
      expect(res.body.creds).toBeDefined();
      expect(res.body.creds.serverUrl).toBe('https://mcp-open.example.com/mcp');
      // NONE mode should NOT have a token field
      expect(res.body.creds.token).toBeUndefined();
    });
  });

  // ─── 7. Internal resolve requires SVC_INTERNAL_TOKEN ──────────────────────

  describe('GET /internal/connector-instances/:id/resolved-credentials — auth', () => {
    it('returns 401 without Authorization header', async () => {
      await request(app.getHttpServer())
        .get('/internal/connector-instances/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/resolved-credentials')
        .expect(401);
    });

    it('returns 401 with wrong bearer token', async () => {
      await request(app.getHttpServer())
        .get('/internal/connector-instances/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/resolved-credentials')
        .set('Authorization', 'Bearer wrong-token-value')
        .expect(401);
    });

    it('returns 404 for non-existent instance with valid token', async () => {
      await request(app.getHttpServer())
        .get('/internal/connector-instances/ffffffff-ffff-4fff-8fff-ffffffffffff/resolved-credentials')
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .expect(404);
    });
  });
});
