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
import { Connector, ConnectorAuthTypeENUM, ConnectorEnvironmentENUM, ConnectorInstance, FlowRun, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM, SecretAccessLog } from '@kineticflux/shared-dto';
import { AppModule } from '../src/app.module.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { jsonBody, httpServer, internalHmacHeaders } from './helpers/http.js';

// ─── Response body shapes ────────────────────────────────────────────────────
interface CredentialSchemaField {
  key: string;
  required: boolean;
  type: string;
}
interface CredentialSchemaBody {
  vendor: string;
  testable: boolean;
  fields: CredentialSchemaField[];
}
interface ConnectorInstanceBody {
  connectorInstanceId: string;
  connectorVendor: string;
  name: string;
}
interface ResolvedCredsBody {
  vendor: string;
  authType: ConnectorAuthTypeENUM;
  creds: { serverUrl?: string; token?: string };
}

// ─── Constants ────────────────────────────────────────────────────────────────

const INTERNAL_TOKEN = 'e2e-mcp-connector-internal-token-32';
let originalSvcInternalToken: string | undefined;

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

  /**
   * A seeded FlowRun used as the X-KF-Run-Id binding for internal credential
   * resolution. The /resolved-credentials endpoint (G2 IDOR fix) derives the
   * organization from the run, so we must supply a valid run id.
   */
  let testFlowRunId: string;

  beforeAll(async () => {
    originalSvcInternalToken = process.env.SVC_INTERNAL_TOKEN;
    process.env.SVC_INTERNAL_TOKEN = INTERNAL_TOKEN;

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    connectorRepo = ds.getRepository(Connector);

    fixture = await seedOrgAndFlow(ds);

    admin = await bootstrapTestUser(ds, fixture.org.organizationId, jwt, [PermissionENUM.CONNECTOR_MANAGE, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);

    // Resolve the MCP catalog connector — seeded by migration.
    const row = await connectorRepo.findOne({ where: { vendor: 'mcp' } });
    if (!row) throw new Error('MCP connector not found in catalog — did the seed migration run?');
    mcpConnector = row;

    // Seed a FlowRun for the X-KF-Run-Id header on the internal /resolved-credentials
    // endpoint (G2 IDOR fix: svc derives org from the run id, not the URL).
    const runRepo = ds.getRepository(FlowRun);
    const run = await runRepo.save(
      runRepo.create({
        organizationId: fixture.org.organizationId,
        flowId: fixture.flow.flowId,
        status: RunStatusENUM.RUNNING,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 0,
        autoRetry: false,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
      } as Partial<FlowRun>),
    );
    testFlowRunId = run.flowRunId;
  });

  afterAll(async () => {
    // Restore SVC_INTERNAL_TOKEN to prevent leaking into sibling suites.
    if (originalSvcInternalToken === undefined) {
      delete process.env.SVC_INTERNAL_TOKEN;
    } else {
      process.env.SVC_INTERNAL_TOKEN = originalSvcInternalToken;
    }

    const orgId = fixture?.org?.organizationId;

    // Delete the seeded FlowRun (seeded for X-KF-Run-Id binding).
    if (testFlowRunId) {
      await ds.getRepository(FlowRun).delete({ flowRunId: testFlowRunId });
    }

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
      expect(mcpConnector.allowedAuthTypes).toEqual(expect.arrayContaining([ConnectorAuthTypeENUM.BEARER, ConnectorAuthTypeENUM.NONE]));
    });
  });

  // ─── 2. Credential schema ─────────────────────────────────────────────────

  describe('GET /connectors/mcp/credential-schema', () => {
    it('returns correct credential schema for vendor=mcp', async () => {
      const res = await request(httpServer(app)).get('/connectors/mcp/credential-schema').expect(200);
      const body = jsonBody<CredentialSchemaBody>(res);

      expect(body.vendor).toBe('mcp');
      expect(body.testable).toBe(true);
      expect(Array.isArray(body.fields)).toBe(true);
      expect(body.fields).toHaveLength(2);

      const keys = body.fields.map((f) => f.key);
      expect(keys).toContain('serverUrl');
      expect(keys).toContain('token');

      // serverUrl is required; token is optional
      const serverUrlField = body.fields.find((f) => f.key === 'serverUrl');
      expect(serverUrlField?.required).toBe(true);
      expect(serverUrlField?.type).toBe('url');

      const tokenField = body.fields.find((f) => f.key === 'token');
      expect(tokenField?.required).toBe(false);
      expect(tokenField?.type).toBe('password');
    });
  });

  // ─── 3. Instance creation with BEARER auth ────────────────────────────────

  // The `serverUrl` field passes through `enforceUrlSsrfGuard` (case 'mcp' in
  // validateCredsShape), which DNS-resolves the host in EVERY environment and
  // fails closed (400 "Invalid MCP credentials") on NXDOMAIN. The host must
  // therefore actually resolve to a public IP — `mcp.example.com` (a non-existent
  // subdomain) does NOT resolve, so we use the apex `example.com`, which does.
  describe('POST /organizations/:orgId/connectors — BEARER auth', () => {
    it('creates an MCP ConnectorInstance with BEARER auth', async () => {
      const orgId = fixture.org.organizationId;

      const res = await request(httpServer(app))
        .post(`/organizations/${orgId}/connectors`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({
          connectorId: mcpConnector.connectorId,
          name: 'e2e-mcp-bearer',
          authType: ConnectorAuthTypeENUM.BEARER,
          credsJson: {
            serverUrl: 'https://example.com/mcp',
            token: 'e2e-test-bearer-token',
          },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        })
        .expect(201);
      const body = jsonBody<ConnectorInstanceBody>(res);

      expect(body.connectorInstanceId).toBeTruthy();
      expect(body.connectorVendor).toBe('mcp');
      expect(body.name).toBe('e2e-mcp-bearer');
      createdInstanceIds.push(body.connectorInstanceId);
    });
  });

  // ─── 4. Instance creation with NONE auth ──────────────────────────────────

  describe('POST /organizations/:orgId/connectors — NONE auth', () => {
    it('creates an MCP ConnectorInstance with NONE auth (no token)', async () => {
      const orgId = fixture.org.organizationId;

      const res = await request(httpServer(app))
        .post(`/organizations/${orgId}/connectors`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({
          connectorId: mcpConnector.connectorId,
          name: 'e2e-mcp-none',
          authType: ConnectorAuthTypeENUM.NONE,
          credsJson: {
            // Same resolvable apex host as the BEARER case (distinct path) so the
            // DNS-resolving 'mcp' SSRF guard passes. See note above test 3.
            serverUrl: 'https://example.com/open-mcp',
          },
          environment: ConnectorEnvironmentENUM.PRODUCTION,
        })
        .expect(201);
      const body = jsonBody<ConnectorInstanceBody>(res);

      expect(body.connectorInstanceId).toBeTruthy();
      expect(body.connectorVendor).toBe('mcp');
      expect(body.name).toBe('e2e-mcp-none');
      createdInstanceIds.push(body.connectorInstanceId);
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

      const path = `/internal/connector-instances/${instance!.connectorInstanceId}/resolved-credentials`;
      const res = await request(httpServer(app))
        .get(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'GET', path))
        .set('x-kf-run-id', testFlowRunId)
        .expect(200);
      const body = jsonBody<ResolvedCredsBody>(res);

      expect(body.vendor).toBe('mcp');
      expect(body.authType).toBe(ConnectorAuthTypeENUM.BEARER);
      expect(body.creds).toBeDefined();
      expect(body.creds.serverUrl).toBe('https://example.com/mcp');
      expect(body.creds.token).toBe('e2e-test-bearer-token');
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

      const path = `/internal/connector-instances/${instance!.connectorInstanceId}/resolved-credentials`;
      const res = await request(httpServer(app))
        .get(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'GET', path))
        .set('x-kf-run-id', testFlowRunId)
        .expect(200);
      const body = jsonBody<ResolvedCredsBody>(res);

      expect(body.vendor).toBe('mcp');
      expect(body.authType).toBe(ConnectorAuthTypeENUM.NONE);
      expect(body.creds).toBeDefined();
      expect(body.creds.serverUrl).toBe('https://example.com/open-mcp');
      // NONE mode should NOT have a token field
      expect(body.creds.token).toBeUndefined();
    });
  });

  // ─── 7. Internal resolve requires SVC_INTERNAL_TOKEN ──────────────────────

  describe('GET /internal/connector-instances/:id/resolved-credentials — auth', () => {
    it('returns 401 without Authorization header', async () => {
      await request(httpServer(app)).get('/internal/connector-instances/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/resolved-credentials').expect(401);
    });

    it('returns 401 with wrong bearer token', async () => {
      await request(httpServer(app)).get('/internal/connector-instances/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/resolved-credentials').set('Authorization', 'Bearer wrong-token-value').expect(401);
    });

    it('returns 404 for non-existent instance with valid token', async () => {
      const path = '/internal/connector-instances/ffffffff-ffff-4fff-8fff-ffffffffffff/resolved-credentials';
      await request(httpServer(app))
        .get(path)
        .set('Authorization', `Bearer ${INTERNAL_TOKEN}`)
        .set(internalHmacHeaders(INTERNAL_TOKEN, 'GET', path))
        // Must include a valid run-id header; without it the endpoint returns 400 instead of 404.
        .set('x-kf-run-id', testFlowRunId)
        .expect(404);
    });
  });
});
