import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { DataSource } from 'typeorm';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Flow, FlowRunKindENUM, FLOW_OUTPUTS_KIND, PermissionENUM, RoleENUM, RunPriorityTierENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthConsentGrant } from '@kineticflux/shared-dto/oauth/oauthConsentGrant.entity';
import { McpServerModeENUM } from '@kineticflux/shared-dto/enums/mcpServer.enum';
import { McpServerFlowKindENUM } from '@kineticflux/shared-dto/enums/mcpServerFlow.enum';
import { FlowIoTypeENUM } from '@kineticflux/shared-dto/enums/flowIo.enum';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { AppModule } from '../src/app.module.js';
import { OAuthTokenService } from '../src/oauth/services/oauthToken.service.js';
import { OAuthClientService } from '../src/oauth/services/oauthClient.service.js';
import { canonicalServerUrl } from '../src/oauth/oauth.config.js';
import { bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { EMPTY_FLOW_GRAPH, seedOrgAndFlow, deleteSeededOrg, type SeededFixture } from './helpers/seedFixtures.js';
import { httpServer, jsonBody } from './helpers/http.js';

jest.setTimeout(120000);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** SDK tool-call result shape we assert against (content is `unknown[]` in the SDK types). */
type ToolResult = { content?: unknown; isError?: boolean };

/** First text-content payload of a tool result. */
function firstText(res: ToolResult): string {
  const content = res.content as Array<{ type: string; text: string }>;
  return content[0].text;
}

/**
 * Assert a `tools/call` rejects with a JSON-RPC error of the given code. The
 * runtime controller throws `McpError(code, …)` for the dispatch's
 * `jsonRpcError` branch (unknown-tool / invalid-params / not-found / internal),
 * which the SDK Server serializes into a JSON-RPC error response — so the SDK
 * client's `callTool` promise REJECTS with an `McpError` carrying `.code`
 * (contrast the shaped success/failure results, which resolve with `isError`).
 */
async function expectRpcError(p: Promise<unknown>, code: number): Promise<void> {
  let caught: unknown;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeDefined();
  expect((caught as { code?: number }).code).toBe(code);
}

/**
 * Virtual MCP server end-to-end suite (program D, task 11) — the integration
 * proof of the whole feature against a REAL Postgres test DB + the REAL
 * `@modelcontextprotocol/sdk` client over Streamable HTTP + a program-C-issued
 * OAuth 2.1 access token.
 *
 * Bootstrap mirrors the C OAuth e2e (`oauth.e2e-spec.ts`) + the Assist MCP e2e
 * (`mcp.e2e-spec.ts`): boot AppModule against the real test DB (migrated; the
 * RBAC seed runs at boot), `app.listen(0, '127.0.0.1')` for a real port the SDK
 * client dials, and mint access tokens directly via
 * `OAuthTokenService.mintAccessToken` (deterministic — no need to drive the full
 * `/authorize`→`/token` dance; the C e2e already proves that path). The
 * `McpOAuthGuard` builds the expected `aud` from the request path's org+slug and
 * `PUBLIC_BASE_URL`, so a token minted with the same org+slug passes regardless
 * of the loopback host the client actually connects to.
 *
 * The sync bridge's Redis wake is only a latency hint; the DB poll is
 * authoritative. This suite exercises exactly that DB-poll path — a run is
 * transitioned to a terminal state by a DIRECT DB write (there is no runner
 * worker in the svc e2e tier, so an enqueued run stays QUEUED until injected),
 * never by orchestrating a live Redis publish. The live-Redis-wake remains
 * unexercised here (a known, accepted residual).
 *
 * Spec §12 cases:
 *  1. Management CRUD + RBAC (no MCP_SERVER_MANAGE → 403 on writes; DTO 400).
 *  2. Runtime `tools/list` matches the assigned fixture flow in BOTH modes
 *     (SELECTED + ALL_EXCEPT), via the real SDK client + a C-issued token.
 *  3. Audience cross-server rejection: a token for server A → 403 at server B.
 *  4. `tools/call` → a flow_runs row with triggeredBy = MCP + mcpServerId set.
 *  5. Invalid args → JSON-RPC -32602 AND no flow_runs row created.
 *  6. Terminal-injected SUCCEEDED run ({kind:FLOW_OUTPUTS}) → `tools/call`
 *     returns the outputs (via the sync-bridge DB poll).
 *  7. Timeout path (tiny syncTimeoutMs, run left RUNNING) → running envelope →
 *     inject terminal → `kf_get_run_result` completes.
 *  8. Foreign-server runId in `kf_get_run_result` → not-found (-32602).
 *  9. Disabled server → the guard denies (403).
 */
describe('Virtual MCP servers (e2e)', () => {
  let app: INestApplication;
  let moduleRef: TestingModule;
  let ds: DataSource;
  let jwt: JwtService;
  let tokenService: OAuthTokenService;
  let clientService: OAuthClientService;

  let baseUrl: string;
  let fixture: SeededFixture;
  let orgId: string;
  let flowId: string;

  let manager: BootstrappedUser; // ADMIN — MCP_SERVER_READ + MCP_SERVER_MANAGE
  let reader: BootstrappedUser; // OPERATOR — MCP_SERVER_READ only (no MANAGE)
  let runtimeUser: BootstrappedUser; // OPERATOR — FLOW_EXECUTE (the MCP user-actor)

  // Runtime fixture servers (created directly so mode/syncTimeoutMs are exact).
  let serverSel: McpServer; // SELECTED, INCLUDE flowA as 'run_onboarding', 20s
  let serverAll: McpServer; // ALL_EXCEPT, no assignments, 20s
  let serverFast: McpServer; // SELECTED, INCLUDE flowA, 300ms (timeout/attribution)
  let serverSync: McpServer; // SELECTED, INCLUDE flowA, 20s (sync-bridge outputs)
  let serverDisabled: McpServer; // SELECTED, isEnabled:false

  let confidentialClientId: string; // a valid, enabled OAuth client row for step-6

  // ── token + client helpers ────────────────────────────────────────────────

  /** Mint a USER-actor access token bound to `server` for `runtimeUser`, with the consent it needs. */
  async function mintUserToken(server: McpServer): Promise<string> {
    const consent = { userId: runtimeUser.user.userId, clientId: confidentialClientId, mcpServerId: server.mcpServerId };
    const grants = ds.getRepository(OAuthConsentGrant);
    await grants.upsert({ ...consent, organizationId: orgId, scopes: ['mcp'], grantedAt: new Date(), revokedAt: null }, ['userId', 'clientId', 'mcpServerId']);
    const { consentGrantId } = await grants.findOneByOrFail({ ...consent, organizationId: orgId });
    const { accessToken } = await tokenService.mintAccessToken({
      sub: `user:${runtimeUser.user.userId}`,
      clientId: confidentialClientId,
      organizationId: orgId,
      mcpServerId: server.mcpServerId,
      slug: server.slug,
      scope: 'mcp',
      tokenVersion: runtimeUser.user.tokenVersion,
      consentGrantId,
    });
    return accessToken;
  }

  /** A connected real-SDK MCP client pointed at `server`'s runtime endpoint. */
  async function makeClient(server: McpServer, token: string): Promise<Client> {
    const url = new URL(`${baseUrl}/organizations/${orgId}/mcp/${server.slug}`);
    const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    const client = new Client({ name: 'kf-mcp-servers-e2e', version: '0.0.1' }, { capabilities: {} });
    await client.connect(transport);
    return client;
  }

  /** Count MCP-attributed runs for a server (for the "no run created" assertion). */
  async function countMcpRuns(server: McpServer): Promise<number> {
    return ds.getRepository(FlowRun).count({ where: { organizationId: orgId, mcpServerId: server.mcpServerId } });
  }

  /**
   * Poll for the newest MCP run enqueued against `server` (the one the current
   * `tools/call` just committed — enqueue commits the QUEUED row before it
   * begins waiting) and transition it to a terminal state via a DIRECT DB write.
   * Returns its runId. This is the sync-bridge DB-poll injection: no live Redis
   * publish is involved.
   */
  async function injectTerminalForServer(server: McpServer, patch: { status: RunStatusENUM; result?: object | null; error?: object | null }): Promise<string> {
    const repo = ds.getRepository(FlowRun);
    let runId: string | undefined;
    for (let i = 0; i < 250 && !runId; i++) {
      const row = await repo.findOne({ where: { organizationId: orgId, mcpServerId: server.mcpServerId }, order: { enqueuedAt: 'DESC' }, select: { flowRunId: true } });
      if (row) runId = row.flowRunId;
      else await sleep(20);
    }
    if (!runId) throw new Error(`no MCP run row appeared for server ${server.slug}`);
    await repo.update({ flowRunId: runId, organizationId: orgId }, { status: patch.status, result: patch.result ?? null, error: patch.error ?? null });
    return runId;
  }

  async function createServer(over: Partial<McpServer> & { slug: string; name: string }): Promise<McpServer> {
    const repo = ds.getRepository(McpServer);
    return repo.save(
      repo.create({
        organizationId: orgId,
        mode: McpServerModeENUM.SELECTED,
        syncTimeoutMs: 20000,
        isEnabled: true,
        createdBy: fixture.seedUserId,
        description: null,
        ...over,
      }),
    );
  }

  async function includeFlow(server: McpServer, toolName: string): Promise<void> {
    const repo = ds.getRepository(McpServerFlow);
    await repo.save(
      repo.create({
        mcpServerId: server.mcpServerId,
        flowId,
        kind: McpServerFlowKindENUM.INCLUDE,
        toolName,
        toolDescription: null,
        enabled: true,
      }),
    );
  }

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    await app.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${(httpServer(app).address() as AddressInfo).port}`;

    ds = moduleRef.get(DataSource);
    jwt = moduleRef.get(JwtService);
    tokenService = moduleRef.get(OAuthTokenService);
    clientService = moduleRef.get(OAuthClientService);

    fixture = await seedOrgAndFlow(ds);
    orgId = fixture.org.organizationId;
    flowId = fixture.flow.flowId;

    // Make the seeded flow's published version callable with a typed contract:
    // required STRING `note` (drives the invalid-args -32602 case) + optional
    // NUMBER `amount`. Without callable=true the toolset derivation skips it.
    const iface: FlowInterfaceDTO = {
      inputs: [
        { name: 'note', type: FlowIoTypeENUM.STRING, required: true },
        { name: 'amount', type: FlowIoTypeENUM.NUMBER, required: false },
      ],
      outputs: [],
      hash: 'e2e-iface-hash',
      callable: true,
    };
    // Raw UPDATE (house pattern, see test/runs/enqueueInterface.e2e-spec.ts and
    // test/flows/flowInterface.e2e-spec.ts's stampCallableInterface): TypeORM's
    // `.update()` second arg is QueryDeepPartialEntity<FlowVersion>, which
    // recursively deep-partials the jsonb `interface` column's array fields and
    // rejects a concrete FlowInterfaceDTO literal. Raw SQL sidesteps that.
    await ds.query(`UPDATE "flow_versions" SET "interface" = $1::jsonb WHERE "flowVersionId" = $2`, [JSON.stringify(iface), fixture.flow.publishedVersionId]);

    manager = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.MCP_SERVER_READ, PermissionENUM.MCP_SERVER_MANAGE, PermissionENUM.FLOW_READ], RoleENUM.ADMIN);
    reader = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.MCP_SERVER_READ], RoleENUM.OPERATOR);
    // OPERATOR grants FLOW_EXECUTE (the MCP user-actor authorization is re-derived
    // from the DB membership, not the JWT) — mirrors the C e2e's eligible user.
    runtimeUser = await bootstrapTestUser(ds, orgId, jwt, [PermissionENUM.FLOW_EXECUTE, PermissionENUM.FLOW_READ], RoleENUM.OPERATOR);

    serverSel = await createServer({ name: 'Selected Tools', slug: 'sel-tools', mode: McpServerModeENUM.SELECTED, syncTimeoutMs: 20000 });
    serverAll = await createServer({ name: 'All Except', slug: 'all-tools', mode: McpServerModeENUM.ALL_EXCEPT, syncTimeoutMs: 20000 });
    serverFast = await createServer({ name: 'Fast Timeout', slug: 'fast-tools', mode: McpServerModeENUM.SELECTED, syncTimeoutMs: 300 });
    serverSync = await createServer({ name: 'Sync Bridge', slug: 'sync-tools', mode: McpServerModeENUM.SELECTED, syncTimeoutMs: 20000 });
    serverDisabled = await createServer({ name: 'Disabled', slug: 'off-tools', mode: McpServerModeENUM.SELECTED, isEnabled: false });

    await includeFlow(serverSel, 'run_onboarding');
    await includeFlow(serverFast, 'run_onboarding');
    await includeFlow(serverSync, 'run_onboarding');

    const minted = await clientService.mintConfidentialClient({
      organizationId: orgId,
      mcpServerId: serverSel.mcpServerId,
      clientName: 'e2e-confidential',
      createdBy: fixture.seedUserId,
    });
    confidentialClientId = minted.clientId;
  });

  afterAll(async () => {
    if (ds) {
      // Explicit teardown of D-owned rows before the shared org cascade, so no
      // FK ordering surprise can leave the org undeletable.
      await ds.getRepository(McpServerFlow).createQueryBuilder().delete().where('"mcpServerId" IN (SELECT "mcpServerId" FROM mcp_servers WHERE "organizationId" = :o)', { o: orgId }).execute();
      await ds.getRepository(OAuthClient).delete({ organizationId: orgId });
      await ds.getRepository(FlowRun).delete({ organizationId: orgId });
      await ds.getRepository(McpServer).delete({ organizationId: orgId });
      await deleteSeededOrg(ds, orgId);
      if (manager) await deleteBootstrappedUser(ds, manager);
      if (reader) await deleteBootstrappedUser(ds, reader);
      if (runtimeUser) await deleteBootstrappedUser(ds, runtimeUser);
    }
    await app?.close();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 1. Management CRUD + RBAC
  // ───────────────────────────────────────────────────────────────────────────
  describe('1. Management CRUD + RBAC', () => {
    const mgmtPath = (): string => `/organizations/${orgId}/mcp-servers`;
    let createdId: string;

    it('manager (MCP_SERVER_MANAGE) can create a server → 201 with a canonical URL', async () => {
      const res = await request(httpServer(app)).post(mgmtPath()).set('Authorization', `Bearer ${manager.accessToken}`).send({ name: 'Ops Tools', slug: 'ops-tools', mode: McpServerModeENUM.SELECTED }).expect(201);
      const body = jsonBody<{ mcpServerId: string; slug: string; mode: string; canonicalUrl: string }>(res);
      expect(body.slug).toBe('ops-tools');
      expect(body.mode).toBe(McpServerModeENUM.SELECTED);
      expect(body.canonicalUrl).toBe(canonicalServerUrl(orgId, 'ops-tools'));
      createdId = body.mcpServerId;
    });

    it('a malformed create body (uppercase slug) → 400 (DTO validation)', async () => {
      await request(httpServer(app)).post(mgmtPath()).set('Authorization', `Bearer ${manager.accessToken}`).send({ name: 'Bad Slug', slug: 'BAD_SLUG' }).expect(400);
    });

    it('reader (MCP_SERVER_READ, no MANAGE) can LIST → 200', async () => {
      const res = await request(httpServer(app)).get(mgmtPath()).set('Authorization', `Bearer ${reader.accessToken}`).expect(200);
      const body = jsonBody<Array<{ mcpServerId: string }>>(res);
      expect(body.some((s) => s.mcpServerId === createdId)).toBe(true);
    });

    it('reader is FORBIDDEN (403) on every write (create / update / delete / assign-flow)', async () => {
      await request(httpServer(app)).post(mgmtPath()).set('Authorization', `Bearer ${reader.accessToken}`).send({ name: 'Nope', slug: 'nope-tools' }).expect(403);
      await request(httpServer(app)).patch(`${mgmtPath()}/${createdId}`).set('Authorization', `Bearer ${reader.accessToken}`).send({ name: 'Renamed' }).expect(403);
      await request(httpServer(app)).put(`${mgmtPath()}/${createdId}/flows/${flowId}`).set('Authorization', `Bearer ${reader.accessToken}`).send({ kind: McpServerFlowKindENUM.INCLUDE }).expect(403);
      await request(httpServer(app)).delete(`${mgmtPath()}/${createdId}`).set('Authorization', `Bearer ${reader.accessToken}`).expect(403);
    });

    it('manager can delete the server → 204', async () => {
      await request(httpServer(app)).delete(`${mgmtPath()}/${createdId}`).set('Authorization', `Bearer ${manager.accessToken}`).expect(204);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Runtime tools/list — both modes, via the real SDK client + C-issued token
  // ───────────────────────────────────────────────────────────────────────────
  describe('2. tools/list in both modes', () => {
    it('SELECTED: advertises the INCLUDE-assigned flow (with its override tool name) + kf_get_run_result', async () => {
      const client = await makeClient(serverSel, await mintUserToken(serverSel));
      try {
        const list = await client.listTools();
        const names = list.tools.map((t) => t.name).sort();
        expect(names).toEqual(['run_onboarding', MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL].sort());
        const tool = list.tools.find((t) => t.name === 'run_onboarding');
        const props = (tool?.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
        expect(Object.keys(props).sort()).toEqual(['amount', 'note']);
      } finally {
        await client.close();
      }
    });

    it('ALL_EXCEPT: advertises every callable org flow (default slugified tool name) + kf_get_run_result', async () => {
      const client = await makeClient(serverAll, await mintUserToken(serverAll));
      try {
        const list = await client.listTools();
        const names = list.tools.map((t) => t.name).sort();
        // seedOrgAndFlow names the flow 'e2e-flow' → slugified 'e2e_flow'.
        expect(names).toEqual(['e2e_flow', MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL].sort());
      } finally {
        await client.close();
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. Audience cross-server rejection
  // ───────────────────────────────────────────────────────────────────────────
  describe('3. audience cross-server rejection', () => {
    it('a token minted for serverSel → 403 at serverAll (aud mismatch, guard step 3)', async () => {
      const selToken = await mintUserToken(serverSel);
      await request(httpServer(app))
        .post(`/organizations/${orgId}/mcp/${serverAll.slug}`)
        .set('Authorization', `Bearer ${selToken}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
        .expect(403);
    });
  });

  it('answers GET with 405, for there is no stream of its own to offer (svc-062-03)', async () => {
    const address = httpServer(app).address() as AddressInfo;
    const headers = { Authorization: `Bearer ${await mintUserToken(serverSel)}`, Accept: 'text/event-stream' };
    const res = await fetch(`http://127.0.0.1:${address.port}/organizations/${orgId}/mcp/${serverSel.slug}`, { headers, signal: AbortSignal.timeout(5_000) });
    expect([res.status, res.headers.get('allow')]).toEqual([405, 'POST']);
    await res.body?.cancel();
  });

  it('a disabled flow is no tool, the picker says why, and it comes back with the flow (svc-064-01)', async () => {
    const names = async (): Promise<string[]> => {
      const client = await makeClient(serverFast, await mintUserToken(serverFast));
      try {
        return (await client.listTools()).tools.map((t) => t.name);
      } finally {
        await client.close();
      }
    };
    const { flowId } = fixture.flow;
    await ds.getRepository(Flow).update({ flowId, organizationId: orgId }, { isActive: false });
    try {
      expect(await names()).not.toContain('run_onboarding');
      const res = await request(httpServer(app)).get(`/organizations/${orgId}/mcp-servers/${serverFast.mcpServerId}/eligible-flows`).set('Authorization', `Bearer ${manager.accessToken}`).expect(200);
      expect(jsonBody<Array<{ flowId: string }>>(res).find((f) => f.flowId === flowId)).toMatchObject({ eligible: false, reason: 'FLOW_DISABLED' });
    } finally {
      await ds.getRepository(Flow).update({ flowId, organizationId: orgId }, { isActive: true });
    }
    expect(await names()).toContain('run_onboarding');
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 4. tools/call → flow_runs row with triggeredBy = MCP + mcpServerId set
  // ───────────────────────────────────────────────────────────────────────────
  describe('4. tools/call attributes the run to the server', () => {
    it('creates a flow_runs row with triggeredBy = MCP and mcpServerId set', async () => {
      const client = await makeClient(serverFast, await mintUserToken(serverFast));
      try {
        // serverFast syncTimeoutMs=300 → the wait times out (no worker runs the
        // enqueued run) → the running envelope carries the runId.
        const res = (await client.callTool({ name: 'run_onboarding', arguments: { note: 'attribute me' } })) as ToolResult;
        expect(res.isError).toBeFalsy();
        const payload = JSON.parse(firstText(res)) as { runId: string; status: string };
        expect(payload.status).toBe('running');

        const row = await ds.getRepository(FlowRun).findOne({ where: { flowRunId: payload.runId, organizationId: orgId } });
        expect(row).toBeTruthy();
        expect(row?.triggeredBy).toBe(RunTriggerENUM.MCP);
        expect(row?.mcpServerId).toBe(serverFast.mcpServerId);
      } finally {
        await client.close();
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. Invalid args → -32602 AND no run row created
  // ───────────────────────────────────────────────────────────────────────────
  describe('5. invalid args', () => {
    it('missing the required `note` input → JSON-RPC -32602 and NO run row created', async () => {
      const client = await makeClient(serverFast, await mintUserToken(serverFast));
      try {
        const before = await countMcpRuns(serverFast);
        await expectRpcError(client.callTool({ name: 'run_onboarding', arguments: {} }), -32602);
        const after = await countMcpRuns(serverFast);
        expect(after).toBe(before);
      } finally {
        await client.close();
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 6. Terminal-injected run → tools/call returns the outputs (sync-bridge poll)
  // ───────────────────────────────────────────────────────────────────────────
  describe('6. sync-bridge returns terminal outputs', () => {
    it('a SUCCEEDED run with a FLOW_OUTPUTS result → tools/call returns those outputs', async () => {
      const client = await makeClient(serverSync, await mintUserToken(serverSync));
      try {
        const callP = client.callTool({ name: 'run_onboarding', arguments: { note: 'welcome' } }) as Promise<ToolResult>;
        // Transition the just-enqueued run to terminal SUCCEEDED via a direct DB
        // write; the waiter's DB poll (serverSync syncTimeoutMs=20s, so it does
        // not time out) picks it up and shapes the outputs.
        await injectTerminalForServer(serverSync, { status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { greeting: 'welcome', count: 3 } } });
        const res = await callP;
        expect(res.isError).toBeFalsy();
        expect(JSON.parse(firstText(res))).toEqual({ greeting: 'welcome', count: 3 });
      } finally {
        await client.close();
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 7. Timeout path → running envelope → kf_get_run_result completes
  // ───────────────────────────────────────────────────────────────────────────
  describe('7. timeout then kf_get_run_result', () => {
    it('returns a running envelope, then kf_get_run_result completes after the run goes terminal', async () => {
      const client = await makeClient(serverFast, await mintUserToken(serverFast));
      try {
        const res = (await client.callTool({ name: 'run_onboarding', arguments: { note: 'poll me' } })) as ToolResult;
        const running = JSON.parse(firstText(res)) as { runId: string; status: string };
        expect(running.status).toBe('running');

        // Direct-INSERT the terminal transition for THIS run (exact id in hand).
        await ds.getRepository(FlowRun).update({ flowRunId: running.runId, organizationId: orgId }, { status: RunStatusENUM.SUCCEEDED, result: { kind: FLOW_OUTPUTS_KIND, outputs: { done: true } } });

        const polled = (await client.callTool({ name: MCP_GET_RUN_RESULT_TOOL, arguments: { runId: running.runId } })) as ToolResult;
        expect(polled.isError).toBeFalsy();
        expect(JSON.parse(firstText(polled))).toEqual({ done: true });
      } finally {
        await client.close();
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 8. Foreign-server runId in kf_get_run_result → not-found
  // ───────────────────────────────────────────────────────────────────────────
  describe('8. foreign-server run id', () => {
    it('kf_get_run_result for a run owned by another server → -32602 (uniform not-found)', async () => {
      // A run attributed to serverAll.
      const repo = ds.getRepository(FlowRun);
      const foreign = await repo.save(
        repo.create({
          organizationId: orgId,
          flowId,
          status: RunStatusENUM.SUCCEEDED,
          triggeredBy: RunTriggerENUM.MCP,
          priorityTier: RunPriorityTierENUM.DEFAULT,
          kind: FlowRunKindENUM.FULL,
          mcpServerId: serverAll.mcpServerId,
          actorUserId: fixture.seedUserId,
          inputs: {},
          flowSnapshot: EMPTY_FLOW_GRAPH,
          attempt: 1,
          maxRetries: 3,
          autoRetry: true,
          result: { kind: FLOW_OUTPUTS_KIND, outputs: { secret: 'nope' } },
        } as Partial<FlowRun>),
      );

      // Queried through a serverFast client (a DIFFERENT mcpServerId) → not found.
      const client = await makeClient(serverFast, await mintUserToken(serverFast));
      try {
        await expectRpcError(client.callTool({ name: MCP_GET_RUN_RESULT_TOOL, arguments: { runId: foreign.flowRunId } }), -32602);
      } finally {
        await client.close();
      }
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 9. Disabled server → the guard denies
  // ───────────────────────────────────────────────────────────────────────────
  describe('9. disabled server', () => {
    it('a valid token for a disabled server → 403 (guard step 5, findEnabled → null)', async () => {
      const token = await mintUserToken(serverDisabled);
      await request(httpServer(app))
        .post(`/organizations/${orgId}/mcp/${serverDisabled.slug}`)
        .set('Authorization', `Bearer ${token}`)
        .set('Content-Type', 'application/json')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
        .expect(403);
    });
  });
});
