import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { PermissionENUM, RoleENUM } from '@kineticflux/shared-dto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AppModule } from '../src/app.module.js';
import type { AddressInfo } from 'node:net';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { MCP_EVENTS, type McpToolInvokedPayload } from '../src/mcp/events/mcp.events.js';

jest.setTimeout(60000);

/**
 * MCP /mcp e2e suite — exercises the real @modelcontextprotocol/sdk client
 * over Streamable HTTP against a real NestJS app + Postgres test DB.
 *
 * Cases:
 *  1. tools/list returns exactly the 6 mcpReadOnly tools
 *  2. list_categories happy path with audit event
 *  3. Cross-org: user from different org gets forbidden
 *  4. list_user_variables — no secret keys in response
 *  5. Cross-org flowId: editor in orgA cannot target orgB flow
 *  6. add_node (not exposed via MCP) → isError, code -32601
 *  7. list_categories with no organizationId → isError, code -32602
 *  8. No Authorization header → HTTP 401 with WWW-Authenticate: Bearer
 */
describe('MCP /mcp (e2e)', () => {
  let app: INestApplication;
  let url: string;
  let ds: DataSource;
  let jwt: JwtService;

  // Org A
  let fixtureA: SeededFixture;
  let editorA: BootstrappedUser; // ADMIN with ORGANIZATION_READ + FLOW_READ + FLOW_EDIT

  // Org B (for cross-org tests)
  let fixtureB: SeededFixture;
  let editorB: BootstrappedUser; // ADMIN in org B — membership only in B

  // Captured audit events
  let captured: { name: string; payload: McpToolInvokedPayload }[] = [];

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.listen(0, '127.0.0.1');

    const addr = httpServer(app).address() as AddressInfo;
    url = `http://127.0.0.1:${addr.port}/mcp`;

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);

    // Seed two independent orgs — each has a flow
    fixtureA = await seedOrgAndFlow(ds);
    fixtureB = await seedOrgAndFlow(ds);

    editorA = await bootstrapTestUser(ds, fixtureA.org.organizationId, jwt, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);

    editorB = await bootstrapTestUser(ds, fixtureB.org.organizationId, jwt, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ, PermissionENUM.FLOW_EDIT], RoleENUM.ADMIN);

    // Subscribe to MCP audit events via the underlying EventEmitter2
    // (KFEventEmitterV2 proxies through it; .on() is available on EventEmitter2)
    const emitter = app.get(EventEmitter2);
    emitter.on(MCP_EVENTS.TOOL_INVOKED, (payload: McpToolInvokedPayload) => {
      captured.push({ name: MCP_EVENTS.TOOL_INVOKED, payload });
    });
  });

  beforeEach(() => {
    captured = [];
  });

  afterAll(async () => {
    await deleteSeededOrg(ds, fixtureA.org.organizationId);
    await deleteSeededOrg(ds, fixtureB.org.organizationId);
    await deleteBootstrappedUser(ds, editorA);
    await deleteBootstrappedUser(ds, editorB);
    await app.close();
  });

  // ---------------------------------------------------------------------------
  // Helper: create a connected MCP client for a given access token
  // ---------------------------------------------------------------------------
  async function makeClient(accessToken: string): Promise<Client> {
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    const client = new Client({ name: 'kf-e2e-client', version: '0.0.1' }, { capabilities: {} });
    await client.connect(transport);
    return client;
  }

  it('answers GET with 405, for there is no stream of its own to offer (svc-062-03)', async () => {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${editorA.accessToken}`, Accept: 'text/event-stream' }, signal: AbortSignal.timeout(5_000) });
    expect([res.status, res.headers.get('allow')]).toEqual([405, 'POST']);
    await res.body?.cancel();
  });

  // ---------------------------------------------------------------------------
  // Case 1: tools/list returns the mcpReadOnly tool surface
  // ---------------------------------------------------------------------------

  describe('tools/list', () => {
    it('returns the mcpReadOnly tool surface and excludes mutation/form tools', async () => {
      const client = await makeClient(editorA.accessToken);
      try {
        const list = await client.listTools();
        const names = list.tools.map((t: { name: string }) => t.name).sort();

        // svc-39-F11: exact allowlist check — not just arrayContaining which
        // cannot catch an accidentally-exposed new mutation/form tool.
        // The authoritative list is every tool with mcpReadOnly:true in
        // svc/src/assist/tools/ at the time this test was written.
        // When a new read-only tool is deliberately added, add it here too.
        const expectedMcpReadOnlyTools = [
          'get_component_schema',
          'get_credential_schema',
          'get_run_error',
          'get_run_status',
          'get_template_instructions',
          'get_vertex_output',
          'list_categories',
          'list_compatible_outputs',
          'list_connector_instances',
          'list_flows',
          'list_runs',
          'list_runs_across_flows',
          'list_triggers',
          'list_user_variables',
          'search_components',
          'wait_for_run',
        ].sort();

        // Length check catches both missing tools and unexpected extra tools.
        expect(names).toHaveLength(expectedMcpReadOnlyTools.length);
        // Member check confirms no rename or typo drift.
        expect(names).toEqual(expectedMcpReadOnlyTools);
      } finally {
        await client.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Case 2: list_categories happy path + audit event
  // ---------------------------------------------------------------------------

  describe('tools/call list_categories', () => {
    it('returns success with text content and emits exactly one mcp.tool.invoked event', async () => {
      const client = await makeClient(editorA.accessToken);
      try {
        const res = await client.callTool({
          name: 'list_categories',
          arguments: { organizationId: fixtureA.org.organizationId },
        });

        expect(res.isError).toBeFalsy();
        expect(Array.isArray(res.content)).toBe(true);
        expect(res.content).toHaveLength(1);
        expect((res.content as Array<{ type: string; text: string }>)[0].type).toBe('text');
        // Text should be parseable JSON
        const text = (res.content as Array<{ type: string; text: string }>)[0].text;
        expect(() => {
          JSON.parse(text);
        }).not.toThrow();
      } finally {
        await client.close();
      }

      // The audit event must have fired exactly once for this tool
      const hits = captured.filter((e) => e.payload.toolName === 'list_categories' && e.payload.outcome === 'success');
      expect(hits).toHaveLength(1);
      expect(captured.filter((e) => e.name === MCP_EVENTS.TOOL_INVOKED)).toHaveLength(1);
    });
  });

  // ---------------------------------------------------------------------------
  // Case 3: Cross-org list_categories — user from a different org → forbidden
  // ---------------------------------------------------------------------------

  describe('tools/call list_categories cross-org', () => {
    it('user in org B cannot query org A — response isError with "forbidden"', async () => {
      const client = await makeClient(editorB.accessToken);
      try {
        const res = await client.callTool({
          name: 'list_categories',
          // editorB only has a membership in org B; passing org A's ID → forbidden
          arguments: { organizationId: fixtureA.org.organizationId },
        });

        expect(res.isError).toBe(true);
        const text = JSON.stringify(res);
        expect(text.toLowerCase()).toMatch(/forbidden/);
      } finally {
        await client.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Case 4: list_user_variables — no secret keys in response payload
  // ---------------------------------------------------------------------------

  describe('tools/call list_user_variables', () => {
    it('returns success and response contains no value/secret/plaintext keys', async () => {
      const client = await makeClient(editorA.accessToken);
      try {
        const res = await client.callTool({
          name: 'list_user_variables',
          arguments: {
            organizationId: fixtureA.org.organizationId,
            flowId: fixtureA.flow.flowId,
          },
        });

        expect(res.isError).toBeFalsy();

        const serialized = JSON.stringify(res);
        // None of these keys should appear in the entire response
        expect(serialized).not.toMatch(/"value"\s*:/);
        expect(serialized).not.toMatch(/"secret"\s*:/);
        expect(serialized).not.toMatch(/"plaintext"\s*:/);
      } finally {
        await client.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Case 5: Cross-org flowId — editor in orgA targets a flow in orgB → forbidden
  // ---------------------------------------------------------------------------

  describe('tools/call list_user_variables cross-org flowId', () => {
    it('editor in org A cannot target a flow owned by org B — response isError', async () => {
      const client = await makeClient(editorA.accessToken);
      try {
        const res = await client.callTool({
          name: 'list_user_variables',
          arguments: {
            // Org A is the requesting org, but the flow belongs to org B
            organizationId: fixtureA.org.organizationId,
            flowId: fixtureB.flow.flowId,
          },
        });

        expect(res.isError).toBe(true);
        const text = JSON.stringify(res);
        expect(text.toLowerCase()).toMatch(/forbidden/);
      } finally {
        await client.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Case 6: add_node (not exposed via MCP) → isError, error code -32601
  // ---------------------------------------------------------------------------

  describe('tools/call add_node (not exposed via MCP)', () => {
    it('returns isError with error code -32601 (MethodNotFound / not exposed)', async () => {
      const client = await makeClient(editorA.accessToken);
      try {
        const res = await client.callTool({
          name: 'add_node',
          arguments: {
            organizationId: fixtureA.org.organizationId,
            componentId: 'kf.http_request',
            label: 'My Node',
          },
        });

        expect(res.isError).toBe(true);
        // The dispatcher returns a -32601 error object in the content
        const serialized = JSON.stringify(res);
        expect(serialized).toContain('-32601');
      } finally {
        await client.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Case 7: list_categories with no organizationId → isError, code -32602
  // ---------------------------------------------------------------------------

  describe('tools/call list_categories with missing organizationId', () => {
    it('returns isError with error code -32602 (InvalidParams)', async () => {
      const client = await makeClient(editorA.accessToken);
      try {
        const res = await client.callTool({
          name: 'list_categories',
          arguments: {}, // organizationId is required by the MCP extra input schema
        });

        expect(res.isError).toBe(true);
        const serialized = JSON.stringify(res);
        expect(serialized).toContain('-32602');
      } finally {
        await client.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Case 8: No Authorization header → HTTP 401 with WWW-Authenticate: Bearer
  // ---------------------------------------------------------------------------

  describe('unauthenticated request', () => {
    it('raw POST without Authorization returns 401', async () => {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });

      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate') ?? '').toMatch(/Bearer/i);
    });
  });
});
