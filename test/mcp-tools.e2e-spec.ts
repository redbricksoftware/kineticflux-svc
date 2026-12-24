import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type CanActivate, INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import {
  AssistToolNameENUM,
  Connector,
  ConnectorAuthTypeENUM,
  ConnectorInstance,
  Flow,
  FlowRun,
  PermissionENUM,
  Role,
  RoleENUM,
  RoleMembership,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  Template,
  TemplateScopeENUM,
  TemplateStatusENUM,
  User,
} from '@kineticflux/shared-dto';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module.js';
import { ASSIST_TOOLS } from '../src/assist/tools/registry.js';
import { ComponentService } from '../src/components/services/component.service.js';
import { McpAuthBridgeGuard } from '../src/mcp/guards/mcp-auth-bridge.guard.js';
import { McpService } from '../src/mcp/services/mcp.service.js';
import { RunsQueryService } from '../src/runs/services/runsQuery.service.js';
import { SecretRefService } from '../src/secretRefs/services/secretRef.service.js';
import { VaultClient } from '../src/secretRefs/services/vault.client.js';
import { bootstrapPlatformUser, bootstrapTestUser, deleteBootstrappedUser, type BootstrappedUser } from './helpers/authBootstrap.js';
import { httpServer } from './helpers/http.js';
import { deleteSeededOrg, seedOrgAndFlow, type SeededFixture } from './helpers/seedFixtures.js';

jest.setTimeout(60_000);

type Answer = { ok: boolean; text: string; data: unknown };

/** Every tool that /mcp offers, called over HTTP in a real app (svc-065-01, svc-065-02). */
describe('MCP tools (e2e)', () => {
  const VERTEX = 'v1';
  const TOKEN_IN_OUTPUT = 'xoxb-1234567890-1234567890-MadeUpForThisTest';
  const PASSWORD = 'made-up-pass';
  const VAULT_VALUE = 'xoxb-9876543210-9876543210-MadeUpForThisTest';

  let app: INestApplication;
  let ds: DataSource;
  let jwt: JwtService;
  let port: number;
  let a: SeededFixture;
  let b: SeededFixture;
  let runOfA: FlowRun;
  let runOfB: FlowRun;
  let reader: BootstrappedUser;
  let colleague: BootstrappedUser;
  let outsider: BootstrappedUser;
  let withoutRights: BootstrappedUser;
  let withoutFlows: BootstrappedUser;
  let templateId: string;
  const others: BootstrappedUser[] = [];

  const companyOf = (fixture: SeededFixture) => (fixture === a ? 'the first company' : 'the other company');
  const saveRun = (fixture: SeededFixture, extra: Partial<FlowRun> = {}) => {
    const runs = ds.getRepository(FlowRun);
    return runs.save(
      runs.create({
        organizationId: fixture.org.organizationId,
        flowId: fixture.flow.flowId,
        status: RunStatusENUM.FAILED,
        triggeredBy: RunTriggerENUM.API,
        priorityTier: RunPriorityTierENUM.DEFAULT,
        attempt: 1,
        maxRetries: 0,
        autoRetry: false,
        inputs: {},
        flowSnapshot: { nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } },
        error: { type: 'VENDOR_ERROR', message: `private to ${companyOf(fixture)}: login with ${TOKEN_IN_OUTPUT} failed`, password: PASSWORD },
        result: { outputs: { [VERTEX]: { answer: `private to ${companyOf(fixture)}`, rows: 3, password: PASSWORD, note: `sent ${TOKEN_IN_OUTPUT} along` } } },
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(),
        ...extra,
      }),
    );
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(VaultClient)
      .useValue({ write: () => Promise.resolve(), read: () => Promise.resolve(VAULT_VALUE), delete: () => Promise.resolve(), kvDeleteMetadata: () => Promise.resolve(), writePolicy: () => Promise.resolve() })
      .compile();
    app = module.createNestApplication();
    await app.init();
    await app.listen(0, '127.0.0.1');
    port = (httpServer(app).address() as AddressInfo).port;
    ds = module.get(DataSource);
    jwt = module.get(JwtService);

    [a, b] = [await seedOrgAndFlow(ds), await seedOrgAndFlow(ds)];
    [runOfA, runOfB] = [await saveRun(a), await saveRun(b)];
    const rights = [PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ];
    reader = await bootstrapTestUser(ds, a.org.organizationId, jwt, rights, RoleENUM.VIEWER);
    colleague = await bootstrapTestUser(ds, a.org.organizationId, jwt, rights, RoleENUM.VIEWER);
    outsider = await bootstrapTestUser(ds, b.org.organizationId, jwt, rights, RoleENUM.VIEWER);
    withoutRights = await bootstrapTestUser(ds, a.org.organizationId, jwt, [], RoleENUM.VIEWER);
    withoutFlows = await bootstrapTestUser(ds, a.org.organizationId, jwt, [PermissionENUM.ORGANIZATION_READ], RoleENUM.VIEWER);

    const slack = await ds.getRepository(Connector).findOneByOrFail({ vendor: 'slack' });
    for (const fixture of [a, b]) {
      const { secretRefId } = await app.get(SecretRefService).createFromForm(fixture.org.organizationId, fixture.flow.flowId, fixture.seedUserId, VAULT_VALUE, 'slack');
      const instances = ds.getRepository(ConnectorInstance);
      await instances.save(instances.create({ organizationId: fixture.org.organizationId, connectorId: slack.connectorId, name: `Slack of ${companyOf(fixture)}`, authType: ConnectorAuthTypeENUM.BOT_TOKEN, secretRefId }));
    }
    const templates = ds.getRepository(Template);
    ({ templateId } = await templates.save(templates.create({ name: 'Template of the test', scope: TemplateScopeENUM.ORG, organizationId: a.org.organizationId, status: TemplateStatusENUM.ACTIVE, nodes: [], edges: [] })));
  });

  afterAll(async () => {
    for (const { org } of [a, b]) {
      await ds.getRepository(ConnectorInstance).delete({ organizationId: org.organizationId });
      await ds.getRepository(Template).delete({ organizationId: org.organizationId });
      await deleteSeededOrg(ds, org.organizationId);
    }
    for (const user of [reader, colleague, outsider, withoutRights, withoutFlows, ...others]) await deleteBootstrappedUser(ds, user);
    await app.close();
  });

  const post = (user: BootstrappedUser, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${user.accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify(body),
    });
  const message = (name: string, args: object, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

  async function call(user: BootstrappedUser, name: string, args: object): Promise<Answer> {
    const text = await (await post(user, message(name, args))).text();
    const line = text.split('\n').find((l) => l.startsWith('data: '));
    if (!line) throw new Error(`no answer from ${name}: ${text}`);
    const { result } = JSON.parse(line.slice(6)) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    return { ok: !result.isError, text, data: JSON.parse(result.content[0].text) };
  }

  const org = (fixture = a) => ({ organizationId: fixture.org.organizationId });
  const flow = (fixture = a) => ({ ...org(fixture), flowId: fixture.flow.flowId });
  const run = (fixture = a) => ({ ...flow(fixture), flowRunId: (fixture === a ? runOfA : runOfB).flowRunId });

  const like = (part: object) => expect.objectContaining(part) as unknown;
  /** The tools that failed on every call before, with what they answer now. */
  const REPAIRED: Array<[AssistToolNameENUM, (fixture?: SeededFixture) => object, () => unknown]> = [
    [AssistToolNameENUM.LIST_RUNS, flow, () => [like({ flowRunId: runOfA.flowRunId, status: 'FAILED', finishedAt: runOfA.finishedAt!.toISOString() })]],
    [AssistToolNameENUM.LIST_RUNS_ACROSS_FLOWS, org, () => [like({ flowRunId: runOfA.flowRunId, flowId: a.flow.flowId })]],
    [AssistToolNameENUM.GET_RUN_STATUS, run, () => like({ flowRunId: runOfA.flowRunId, status: 'FAILED', hasError: true })],
    [AssistToolNameENUM.WAIT_FOR_RUN, run, () => like({ flowRunId: runOfA.flowRunId, finished: true, timedOut: false })],
    [AssistToolNameENUM.GET_RUN_ERROR, run, () => ({ error: like({ type: 'VENDOR_ERROR', message: expect.stringContaining(`private to ${companyOf(a)}: login with [`) as string }) })],
    [AssistToolNameENUM.GET_VERTEX_OUTPUT, (f) => ({ ...run(f), vertexId: VERTEX }), () => ({ output: like({ answer: `private to ${companyOf(a)}`, rows: 3 }) })],
    [AssistToolNameENUM.LIST_CONNECTOR_INSTANCES, org, () => ({ instances: [like({ name: `Slack of ${companyOf(a)}`, vendor: 'slack' })] })],
    [AssistToolNameENUM.GET_CREDENTIAL_SCHEMA, (f) => ({ ...org(f), vendor: 'slack' }), () => like({ vendor: 'slack', authTypes: ['BOT_TOKEN', 'OAUTH2'] })],
  ];
  const WORKING: typeof REPAIRED = [
    [AssistToolNameENUM.GET_COMPONENT_SCHEMA, (f) => ({ ...org(f), componentId: 'kineticflux.llm' }), () => like({ componentId: 'kineticflux.llm' })],
    [AssistToolNameENUM.SEARCH_COMPONENTS, (f) => ({ ...org(f), query: 'slack' }), () => ({ results: expect.arrayContaining([like({ category: expect.any(String) as unknown })]) as unknown })],
    [AssistToolNameENUM.LIST_CATEGORIES, org, () => expect.anything() as unknown],
    [AssistToolNameENUM.LIST_COMPATIBLE_OUTPUTS, (f) => ({ ...org(f), componentId: 'kineticflux.llm', inputName: 'temperature' }), () => ({ compatibleOutputs: expect.any(Array) as unknown, truncated: true })],
    [AssistToolNameENUM.GET_TEMPLATE_INSTRUCTIONS, (f) => ({ ...org(f), templateId }), () => like({ templateId })],
    [AssistToolNameENUM.LIST_FLOWS, org, () => ({ flows: [like({ flowId: a.flow.flowId })], nextCursor: null })],
    [AssistToolNameENUM.LIST_TRIGGERS, flow, () => expect.anything() as unknown],
    [AssistToolNameENUM.LIST_USER_VARIABLES, flow, () => expect.anything() as unknown],
  ];

  it('this list has every tool that is offered', () => {
    expect([...REPAIRED, ...WORKING].map(([name]) => name).sort()).toEqual(
      ASSIST_TOOLS.filter((t) => t.mcpReadOnly)
        .map((t) => t.name)
        .sort(),
    );
  });

  it.each([...REPAIRED, ...WORKING])('%s answers', async (name, args, expected) => {
    const answer = await call(reader, name, args());
    expect(answer).toMatchObject({ ok: true });
    expect(answer.data).toEqual(expected());
  });

  describe.each(REPAIRED)('%s', (name, args) => {
    const refusal = { ok: false, data: { message: 'forbidden' } };

    it('refuses a member without the right', async () => {
      expect(await call(withoutRights, name, args())).toMatchObject(refusal);
      // Over REST the same data takes FLOW_READ.
      if (name !== AssistToolNameENUM.GET_CREDENTIAL_SCHEMA) expect(await call(withoutFlows, name, args())).toMatchObject(refusal);
    });

    it('refuses who is in another organization, also with a token that still has the right', async () => {
      expect(await call(outsider, name, args())).toMatchObject(refusal);

      const former = await bootstrapTestUser(ds, a.org.organizationId, jwt, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ], RoleENUM.VIEWER);
      others.push(former);
      await ds.getRepository(RoleMembership).update({ roleMembershipId: former.roleMembershipId }, { isActive: false });
      expect(await call(former, name, args())).toMatchObject(refusal);
    });

    it('answers nothing of another organization under the own organization', async () => {
      const answer = await call(reader, name, { ...args(b), ...org() });
      expect(answer.text).not.toContain(companyOf(b));
      expect(answer.text).not.toContain(runOfB.flowRunId);
      expect(answer.text).not.toContain('VENDOR_ERROR');
      if (args !== org && name !== AssistToolNameENUM.GET_CREDENTIAL_SCHEMA) expect(answer).toMatchObject(refusal);
    });

    it('shows no secret and nothing about where it is kept', async () => {
      const { text } = await call(reader, name, args());
      for (const secret of [TOKEN_IN_OUTPUT, PASSWORD, VAULT_VALUE, 'secretRef', 'vaultPath']) expect(text).not.toContain(secret);
    });

    it('refuses who has to change the password first', async () => {
      const newcomer = await bootstrapTestUser(ds, a.org.organizationId, jwt, [PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ], RoleENUM.VIEWER);
      others.push(newcomer);
      await ds.getRepository(User).update({ userId: newcomer.user.userId }, { mustChangePassword: true });
      const res = await post(newcomer, message(name, args()));
      expect([res.status, await res.text()]).toEqual([403, expect.stringContaining('PASSWORD_CHANGE_REQUIRED')]);
    });
  });

  it.each([AssistToolNameENUM.GET_RUN_STATUS, AssistToolNameENUM.WAIT_FOR_RUN, AssistToolNameENUM.GET_RUN_ERROR, AssistToolNameENUM.GET_VERTEX_OUTPUT])('%s: a run of another organization, or of another flow, is not found by its id', async (name) => {
    const flows = ds.getRepository(Flow);
    const secondFlow = await flows.save(flows.create({ organizationId: a.org.organizationId, name: 'second', isActive: true }));
    for (const args of [
      { ...flow(), flowRunId: runOfB.flowRunId },
      { ...org(), flowId: secondFlow.flowId, flowRunId: runOfA.flowRunId },
    ]) {
      const answer = await call(reader, name, { ...args, ...(name === AssistToolNameENUM.GET_VERTEX_OUTPUT ? { vertexId: VERTEX } : {}) });
      expect(answer.ok).toBe(false);
      expect(answer.text).not.toContain('private to');
      expect(answer.text).not.toContain('FAILED');
    }
    await flows.delete({ organizationId: a.org.organizationId, flowId: secondFlow.flowId });
  });

  it('a big output is cut after the secrets are taken out', async () => {
    const big = await saveRun(a, { result: { outputs: { [VERTEX]: { note: `sent ${TOKEN_IN_OUTPUT} along`, password: PASSWORD, pad: 'some words '.repeat(2_000) } } } });
    const { ok, text } = await call(reader, AssistToolNameENUM.GET_VERTEX_OUTPUT, { ...run(), flowRunId: big.flowRunId, vertexId: VERTEX });
    await ds.getRepository(FlowRun).delete({ organizationId: a.org.organizationId, flowRunId: big.flowRunId });
    expect(ok).toBe(true);
    expect(text.length).toBeLessThan(12_000);
    expect(text).not.toContain(TOKEN_IN_OUTPUT);
    expect(text).not.toContain(PASSWORD);
  });

  it('the schema of every component arrives whole', async () => {
    // The ones with a key that was withheld, and every tenth of the others.
    const chosen = app
      .get(ComponentService)
      .listManifests()
      .filter((m, i) => i % 10 === 0 || (i % 3 === 0 && /"(?:value|secret)":/.test(JSON.stringify([m.inputs, m.outputs]))));
    expect(chosen.length).toBeGreaterThan(150);
    for (const m of chosen) {
      const { data } = await call(reader, AssistToolNameENUM.GET_COMPONENT_SCHEMA, { ...org(), componentId: m.componentId });
      expect(data).toMatchObject(JSON.parse(JSON.stringify({ componentId: m.componentId, inputs: m.inputs, outputs: m.outputs })) as object);
    }
  });

  it('the list of flows can be read page by page', async () => {
    const flows = ds.getRepository(Flow);
    const second = await flows.save(flows.create({ organizationId: a.org.organizationId, name: 'second', isActive: true }));
    const first = (await call(reader, AssistToolNameENUM.LIST_FLOWS, { ...org(), limit: 1 })).data as { flows: Array<{ flowId: string }>; nextCursor: string };
    const next = (await call(reader, AssistToolNameENUM.LIST_FLOWS, { ...org(), limit: 1, cursor: first.nextCursor })).data as typeof first;
    await flows.delete({ organizationId: a.org.organizationId, flowId: second.flowId });
    expect([...first.flows, ...next.flows].map((f) => f.flowId).sort()).toEqual([a.flow.flowId, second.flowId].sort());
  });

  it('impersonation does not reach the tools, neither as the target nor as the administrator', async () => {
    const admin = await bootstrapPlatformUser(ds, jwt, [PermissionENUM.PLATFORM_ADMIN, PermissionENUM.PLATFORM_IMPERSONATE, PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ]);
    others.push(admin);
    const memberships = ds.getRepository(RoleMembership);
    const platform = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.PLATFORM_ADMIN });
    await memberships.save(memberships.create({ userId: admin.user.userId, organizationId: undefined, roleId: platform.roleId, isActive: true }));
    // Also a member of the organization, so that nothing but the impersonation can be the reason.
    const viewer = await ds.getRepository(Role).findOneByOrFail({ roleENUM: RoleENUM.VIEWER });
    await memberships.save(memberships.create({ userId: admin.user.userId, organizationId: a.org.organizationId, roleId: viewer.roleId, isActive: true }));
    expect(await call(admin, AssistToolNameENUM.LIST_RUNS, flow())).toMatchObject({ ok: true });

    const start = await fetch(`http://127.0.0.1:${port}/platform/impersonate`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ targetUserId: reader.user.userId, targetOrgId: a.org.organizationId, reason: 'a test of the MCP tools' }),
    });
    expect([start.status, await start.text()]).toEqual([201, expect.any(String)]);
    try {
      const elevated = { 'x-impersonation-elevate': '1', 'x-impersonation-reason': Buffer.from('a test of the MCP tools').toString('base64') };
      for (const [name, args] of REPAIRED) {
        const plain = await post(admin, message(name, args()));
        expect([name, plain.status, await plain.text()]).toEqual([name, 403, expect.stringContaining('IMPERSONATION_READ_ONLY')]);
        const raised = await post(admin, message(name, args()), elevated);
        expect([name, raised.status, await raised.text()]).toEqual([name, 403, expect.stringContaining('IMPERSONATION_NOT_ALLOWED')]);
      }
    } finally {
      await ds.query(`DELETE FROM impersonation_elevations WHERE "sessionId" IN (SELECT id FROM impersonation_sessions WHERE "adminUserId" = $1)`, [admin.user.userId]);
      await ds.query(`DELETE FROM impersonation_sessions WHERE "adminUserId" = $1`, [admin.user.userId]);
      await ds.query(`DELETE FROM platform_audit_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
      await ds.query(`DELETE FROM platform_event_logs WHERE "actorUserId" = $1`, [admin.user.userId]);
      await memberships.delete({ userId: admin.user.userId });
    }
  });

  it('a wait ends when the client leaves', async () => {
    const running = await saveRun(a, { status: RunStatusENUM.RUNNING, finishedAt: null, error: null, result: null });
    const looks = jest.spyOn(app.get(RunsQueryService), 'getStatus');
    try {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { authorization: `Bearer ${reader.accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' } });
      req.on('error', () => undefined);
      req.end(JSON.stringify(message(AssistToolNameENUM.WAIT_FOR_RUN, { ...run(), flowRunId: running.flowRunId, timeoutMs: 20_000 })));
      while (looks.mock.calls.length < 1) await new Promise((r) => setTimeout(r, 50));
      req.destroy();
      await new Promise((r) => setTimeout(r, 500));
      const before = looks.mock.calls.length;
      await new Promise((r) => setTimeout(r, 3_500));
      expect(looks.mock.calls.length).toBe(before);
    } finally {
      looks.mockRestore();
      await ds.getRepository(FlowRun).delete({ organizationId: a.org.organizationId, flowRunId: running.flowRunId });
    }
  });

  it.each(['POST', 'GET'])('nothing starts for a client that left during the checks (%s, svc-933-04)', async (method) => {
    const build = jest.spyOn(app.get(McpService), 'buildServer');
    const guard: CanActivate = McpAuthBridgeGuard.prototype;
    const check = guard.canActivate.bind(guard);
    const closed: Array<Promise<unknown>> = [];
    const slow = jest.spyOn(guard, 'canActivate').mockImplementation(async (context) => {
      const res = context.switchToHttp().getResponse<http.ServerResponse>();
      closed.push(new Promise((resolve) => res.once('close', resolve)));
      await closed[0];
      return check(context) as boolean;
    });
    try {
      const req = http.request({ host: '127.0.0.1', port, method, path: '/mcp', headers: { authorization: `Bearer ${reader.accessToken}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' } });
      req.on('error', () => undefined);
      req.end(method === 'POST' ? JSON.stringify(message(AssistToolNameENUM.LIST_FLOWS, {})) : undefined);
      while (closed.length < 1) await new Promise((r) => setTimeout(r, 10));
      req.destroy();
      await closed[0];
      await new Promise((r) => setTimeout(r, 500));
      expect(build).not.toHaveBeenCalled();
    } finally {
      slow.mockRestore();
      build.mockRestore();
    }
  });

  it('60 calls in a minute for one person, whatever the tool and also in batches, and none of them at the cost of a colleague behind the same address', async () => {
    process.env.NODE_ENV = 'development'; // the limit is off in tests
    try {
      const batch = REPAIRED.map(([name, args], i) => message(name, args(), i + 1));
      for (let i = 0; i < 7; i++) expect((await post(reader, batch)).status).toBe(200);
      const last = await post(reader, batch);
      expect(last.status).toBe(429);
      expect(last.headers.get('retry-after')).toMatch(/^\d+$/);
      for (const [name, args] of REPAIRED) expect((await post(reader, message(name, args()))).status).toBe(429);

      for (let i = 0; i < 60; i++) expect((await post(colleague, message(AssistToolNameENUM.GET_RUN_STATUS, run()))).status).toBe(200);
      expect((await post(colleague, message(AssistToolNameENUM.GET_RUN_STATUS, run()))).status).toBe(429);
    } finally {
      process.env.NODE_ENV = 'test';
    }
  });
});
