import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ClassSerializerInterceptor, Global, Module, type INestApplication, type Provider, UnauthorizedException } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { EventEmitter2, EventEmitterModule } from '@nestjs/event-emitter';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import jsonwebtoken from 'jsonwebtoken';
import { Client as Client2025 } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as Transport2025 } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PermissionENUM, RunStatusENUM } from '@kineticflux/shared-dto';
import { AgentAuthService } from '../agents/services/agentAuth.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { AccessTokenGuard } from '../auth/guards/accessToken.guard.js';
import { PasswordChangeRequiredGuard } from '../auth/guards/passwordChangeRequired.guard.js';
import { PermissionsRESTGuard } from '../auth/guards/permissionsREST.guard.js';
import { AccessTokenStrategy, ACCESS_TOKEN_SECRET_INJECT } from '../auth/strategies/accessToken.strategy.js';
import { UserService } from '../auth/services/user.service.js';
import { COMPONENT_MANIFESTS_TOKEN } from '../components/component.constants.js';
import { ComponentsModule } from '../components/components.module.js';
import { ComponentService } from '../components/services/component.service.js';
import { ComponentAIMetadataModule } from '../component-ai-metadata/component-ai-metadata.module.js';
import { ComponentAIMetadataService } from '../component-ai-metadata/services/component-ai-metadata.service.js';
import { ConnectorsModule } from '../connectors/connectors.module.js';
import { ConnectorInstanceService } from '../connectors/services/connectorInstance.service.js';
import { ConnectorRegistryService } from '../connectors/services/connectorRegistry.service.js';
import { GlobalExceptionFilter } from '../exception.filter.js';
import { FlowsModule } from '../flows/flows.module.js';
import { FlowSecretsForReadersInterceptor } from '../flows/services/flowSecretsForReaders.js';
import { FlowService } from '../flows/services/flow.service.js';
import { OAuthTokenService } from '../oauth/services/oauthToken.service.js';
import { OrganizationModule } from '../organization/organization.module.js';
import { MembershipService } from '../organization/services/membership.service.js';
import { RunsModule } from '../runs/runs.module.js';
import { RunInspectorService } from '../runs/services/runInspector.service.js';
import { RunsQueryService } from '../runs/services/runsQuery.service.js';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { SecretRefService } from '../secretRefs/services/secretRef.service.js';
import { RateLimitGuard } from '../shared/guards/rateLimit.guard.js';
import { mountRequestBodies } from '../requestBodies/mountRequestBodies.js';
import { OneObjectValidationPipe } from '../shared/oneObjectValidationPipe.js';
import { TemplatesModule } from '../templates/templates.module.js';
import { TemplateService } from '../templates/services/template.service.js';
import { WebhookRateLimitGuard } from '../triggers/guards/webhook-rate-limit.guard.js';
import { MCP_EVENTS, type McpToolInvokedPayload } from './events/mcp.events.js';
import { McpModule } from './mcp.module.js';

const SECRET = 'a-secret-for-the-tokens-of-this-test';
const ORG = '00000000-0000-4000-8000-000000000001';
const OTHER_ORG = '00000000-0000-4000-8000-000000000002';
const FLOW = '00000000-0000-4000-8000-000000000010';
const OTHER_FLOW = '00000000-0000-4000-8000-000000000020';
const RUN = '00000000-0000-4000-8000-000000000003';
const MARK = '[withheld: value matched secret heuristics]';
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;

/** What the tools ask, answered without a database. */
const components = { listManifests: jest.fn(() => [{ componentId: 'slack', displayName: 'Slack', description: '', category: 'chat', inputs: [], outputs: [] }]) };
const membership = { isMember: jest.fn((userId: string, organizationId: string) => Promise.resolve(userId !== 'left' && organizationId === ORG)) };
const flows = { getOwningOrgId: jest.fn((flowId: string) => Promise.resolve(flowId === FLOW ? ORG : flowId === OTHER_FLOW ? OTHER_ORG : null)) };
const secretRefs = { listVariableNamesForFlow: jest.fn((): Promise<unknown[]> => Promise.resolve([])) };
const runsQuery = { getStatus: jest.fn((): Promise<unknown> => Promise.resolve({ flowRunId: RUN, status: RunStatusENUM.SUCCEEDED, startedAt: new Date(0), finishedAt: null, hasError: false })) };
const runInspector = { getVertexOutput: jest.fn((): Promise<unknown> => Promise.resolve({ value: 'plain' })), getError: jest.fn() };

/** In place of a feature module, with its services as above. */
function standIn(...providers: Provider[]) {
  @Module({ providers, exports: providers })
  class StandIn {}
  return StandIn;
}

const mustChangePassword = new Set<string>();
@Global()
@Module({
  imports: [PassportModule],
  providers: [
    AccessTokenStrategy,
    { provide: ACCESS_TOKEN_SECRET_INJECT, useValue: SECRET },
    { provide: UserService, useValue: { findActiveById: (id: string) => Promise.resolve(id === 'gone' ? null : { tokenVersion: 1, mustChangePassword: mustChangePassword.has(id) }) } },
    { provide: COMPONENT_MANIFESTS_TOKEN, useValue: [] },
    // The reader of bodies asks these about agents, MCP tokens and webhooks. None comes here.
    { provide: AgentAuthService, useValue: { verifyBearer: () => Promise.reject(new UnauthorizedException()) } },
    { provide: OAuthTokenService, useValue: { verifyAccessToken: () => Promise.reject(new UnauthorizedException()) } },
    { provide: WebhookRateLimitGuard, useValue: { countAddress: () => Promise.reject(new Error('not a webhook')) } },
  ],
  exports: [COMPONENT_MANIFESTS_TOKEN],
})
class SignIn {}

const RIGHTS = [PermissionENUM.ORGANIZATION_READ, PermissionENUM.FLOW_READ];
const tokenOf = (sub: string, permissions = RIGHTS, organizationId = ORG, options: jsonwebtoken.SignOptions = { expiresIn: 600 }) =>
  jsonwebtoken.sign({ sub, username: sub, tokenVersion: 1, userPermissions: [{ organizationId, permissions }] }, SECRET, options);

/** The pipeline of app.module.ts and main.ts around the module as it is, without databases. */
async function startEndpoint(): Promise<{ app: INestApplication; port: number; events: McpToolInvokedPayload[] }> {
  const module = await Test.createTestingModule({
    imports: [EventEmitterModule.forRoot({ wildcard: true }), ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]), SignIn, McpModule],
    providers: [
      { provide: APP_GUARD, useClass: RateLimitGuard },
      { provide: APP_GUARD, useClass: AccessTokenGuard },
      { provide: APP_GUARD, useClass: PermissionsRESTGuard },
      { provide: APP_GUARD, useClass: PasswordChangeRequiredGuard },
      { provide: APP_INTERCEPTOR, useClass: FlowSecretsForReadersInterceptor },
      { provide: APP_INTERCEPTOR, useClass: ClassSerializerInterceptor },
    ],
  })
    .overrideModule(AuthModule)
    .useModule(standIn())
    .overrideModule(ComponentsModule)
    .useModule(standIn({ provide: ComponentService, useValue: components }))
    .overrideModule(ComponentAIMetadataModule)
    .useModule(standIn({ provide: ComponentAIMetadataService, useValue: {} }))
    .overrideModule(FlowsModule)
    .useModule(standIn({ provide: FlowService, useValue: flows }))
    .overrideModule(TemplatesModule)
    .useModule(standIn({ provide: TemplateService, useValue: {} }))
    .overrideModule(SecretRefsModule)
    .useModule(standIn({ provide: SecretRefService, useValue: secretRefs }))
    .overrideModule(OrganizationModule)
    .useModule(standIn({ provide: MembershipService, useValue: membership }))
    .overrideModule(ConnectorsModule)
    .useModule(standIn({ provide: ConnectorInstanceService, useValue: {} }, { provide: ConnectorRegistryService, useValue: {} }))
    .overrideModule(RunsModule)
    .useModule(standIn({ provide: RunsQueryService, useValue: runsQuery }, { provide: RunInspectorService, useValue: runInspector }))
    .compile();
  const app = module.createNestApplication({ bodyParser: false, logger: false });
  mountRequestBodies(app);
  app.use((req: http.IncomingMessage & { impersonation?: object }, _res: unknown, next: () => void) => {
    if (req.headers['x-test-impersonation']) req.impersonation = { sessionId: 's' };
    next();
  });
  app.useGlobalPipes(new OneObjectValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new GlobalExceptionFilter());
  await app.init();
  await app.listen(0, '127.0.0.1');
  const events: McpToolInvokedPayload[] = [];
  app.get(EventEmitter2).on(MCP_EVENTS.TOOL_INVOKED, (payload: McpToolInvokedPayload) => events.push(payload));
  return { app, port: ((app.getHttpServer() as http.Server).address() as AddressInfo).port, events };
}

interface ToolAnswer {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

describe('the built-in MCP server over HTTP', () => {
  let app: INestApplication;
  let port: number;
  let events: McpToolInvokedPayload[];
  let users = 0;
  /** Everybody has a limit of 60 calls, so each test has a person of its own. */
  let user: string;

  beforeAll(async () => {
    ({ app, port, events } = await startEndpoint());
  });
  afterAll(() => app.close());
  beforeEach(() => {
    user = `u${++users}`;
    events.length = 0;
    jest.clearAllMocks();
  });

  const url = () => new URL(`http://127.0.0.1:${port}/mcp`);
  const headersOf = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' });
  const send = (body: unknown, headers: Record<string, string> = {}, token = tokenOf(user)) => fetch(url(), { method: 'POST', headers: { ...headersOf(token), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const message = (name: unknown, args?: object, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, ...(args && { arguments: args }) } });
  /** The JSON-RPC messages of an answer, which come as events. */
  const messagesOf = async (res: Response) =>
    (await res.text())
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as { id: number; result?: ToolAnswer; error?: { code: number; message: string } });

  async function as2025<T>(work: (client: Client2025) => Promise<T>, token = tokenOf(user)): Promise<T> {
    const client = new Client2025({ name: 'test', version: '0' }, { capabilities: {} });
    await client.connect(new Transport2025(url(), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    try {
      return await work(client);
    } finally {
      await client.close();
    }
  }
  const call = (name: string, args: Record<string, unknown>, token?: string) => as2025((client) => client.callTool({ name, arguments: args }) as Promise<ToolAnswer>, token);
  const dataOf = (answer: ToolAnswer): unknown => JSON.parse(answer.content[0].text);
  const inFlow = { organizationId: ORG, flowId: FLOW };

  it('shows clients the same tools, with the same descriptions and schemas', async () => {
    const { tools } = await as2025((client) => client.listTools());
    expect(tools).toMatchSnapshot();
    for (const { inputSchema } of tools) expect(inputSchema.required).toContain('organizationId');
  });

  it('introduces itself as before', async () => {
    const [info, capabilities] = await as2025((client) => Promise.resolve([client.getServerVersion(), client.getServerCapabilities()]));
    expect(info).toEqual({ name: 'kf-svc-mcp', version: '0.1.0' });
    expect(capabilities?.tools).toBeDefined();
    expect(capabilities).not.toHaveProperty('resources');
    expect(capabilities).not.toHaveProperty('prompts');
  });

  describe('who may come in', () => {
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    it.each([
      ['no token', {}],
      ['a token of somebody else', { authorization: `Bearer ${jsonwebtoken.sign({ sub: 'u', tokenVersion: 1 }, 'another secret')}` }],
      ['an expired token', { authorization: `Bearer ${tokenOf('u', RIGHTS, ORG, { expiresIn: -1 })}` }],
      ['a deleted user', { authorization: `Bearer ${tokenOf('gone')}` }],
    ])('401 for %s', async (_what, headers) => {
      for (const method of ['POST', 'GET']) {
        const res = await fetch(url(), { method, headers: { 'content-type': 'application/json', ...headers }, ...(method === 'POST' && { body: JSON.stringify(list) }) });
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer');
        expect(await res.json()).toEqual({ statusCode: 401, message: 'Unauthorized', error: 'Unauthorized' });
      }
    });

    it('403 for a temporary password and for impersonation, as the global guards do elsewhere', async () => {
      mustChangePassword.add(user);
      const password = await send(list);
      expect([password.status, await password.json()]).toEqual([403, expect.objectContaining({ code: 'PASSWORD_CHANGE_REQUIRED' })]);
      mustChangePassword.delete(user);
      const impersonated = await send(list, { 'x-test-impersonation': '1' });
      expect([impersonated.status, await impersonated.json()]).toEqual([403, expect.objectContaining({ code: 'IMPERSONATION_NOT_ALLOWED' })]);
    });

    it('somebody without any right may see the list, for the global permission guard is not asked', async () => {
      expect((await send(list, {}, tokenOf(user, []))).status).toBe(200);
    });

    it.each(['https://claude.ai', 'https://attacker.example', 'null', 'chrome-extension://abcdefghijklmnop'])('a request with the origin %s is served, for the token decides', async (origin) => {
      expect((await send(list, { origin })).status).toBe(200);
    });

    it.each(['api.kineticflux.ai', 'svc.internal:3000', 'a_b.example', '10.0.0.7'])('and one for the host %s, whatever the proxy sends', async (host) => {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { ...headersOf(tokenOf(user)), host, 'x-forwarded-host': 'api.kineticflux.ai', 'x-forwarded-proto': 'https' } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end(JSON.stringify(list));
      });
      expect(status).toBe(200);
    });
  });

  it('answers GET with 405', async () => {
    const res = await fetch(url(), { headers: headersOf(tokenOf(user)) });
    expect([res.status, res.headers.get('allow'), await res.json()]).toEqual([405, 'POST', { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }]);
  });

  it('there is nothing at the other methods', async () => {
    for (const method of ['DELETE', 'PUT', 'PATCH']) expect([method, (await fetch(url(), { method, headers: headersOf(tokenOf(user)) })).status]).toEqual([method, 404]);
  });

  describe('what a call answers, and what is written down about it', () => {
    const audited = (entry: Partial<McpToolInvokedPayload>) => expect(events).toEqual([{ userId: user, organizationId: ORG, durationMs: expect.any(Number) as number, ...entry }]);
    const refusal = (error: object) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify(error) }] });
    const FORBIDDEN = refusal({ code: -32000, message: 'forbidden', data: { kind: 'forbidden' } });

    it('success', async () => {
      expect(await call('list_categories', { organizationId: ORG })).toEqual({ content: [{ type: 'text', text: '{"categories":["chat"]}' }] });
      audited({ toolName: 'list_categories', outcome: 'success' });
    });

    it.each(['no_such_tool', 'add_node', 'constructor', '__proto__', 'toString', ''])('not_found for "%s"', async (name) => {
      expect(await call(name, { organizationId: ORG })).toEqual(refusal({ code: -32601, message: `unknown tool: ${name}` }));
      audited({ toolName: name, organizationId: null, outcome: 'not_found' });
    });

    it.each([
      ['list_categories', {}, 'organizationId: Invalid input: expected string, received undefined'],
      ['list_categories', { organizationId: 'x' }, 'organizationId: Invalid UUID'],
      ['list_categories', { organizationId: ORG, extra: 1 }, ': Unrecognized key: "extra"'],
      ['list_user_variables', { organizationId: ORG }, 'flowId: Invalid input: expected string, received undefined'],
      ['get_run_status', { organizationId: ORG }, 'flowRunId: Invalid input: expected string, received undefined; flowId: Invalid input: expected string, received undefined'],
    ])('invalid_params for %s %j', async (name, args, issues) => {
      expect(await call(name, args)).toEqual(refusal({ code: -32602, message: issues }));
      audited({ toolName: name, organizationId: null, outcome: 'invalid_params' });
    });

    it('invalid_params without any arguments', async () => {
      const [{ result }] = await messagesOf(await send(message('list_categories')));
      expect(result).toEqual(refusal({ code: -32602, message: 'organizationId: Invalid input: expected string, received undefined' }));
      audited({ toolName: 'list_categories', organizationId: null, outcome: 'invalid_params' });
    });

    it('forbidden without the right, and nothing else is asked', async () => {
      expect(await call('list_user_variables', inFlow, tokenOf(user, [PermissionENUM.ORGANIZATION_READ]))).toEqual(FORBIDDEN);
      audited({ toolName: 'list_user_variables', outcome: 'forbidden' });
      expect(membership.isMember).not.toHaveBeenCalled();
      expect(flows.getOwningOrgId).not.toHaveBeenCalled();
    });

    it('forbidden for who has left the organization, also with a token that still has the right', async () => {
      user = 'left';
      expect(await call('list_user_variables', inFlow)).toEqual(FORBIDDEN);
      audited({ toolName: 'list_user_variables', outcome: 'forbidden' });
      expect(flows.getOwningOrgId).not.toHaveBeenCalled();
    });

    it('the same words for a flow of another organization and for one that does not exist', async () => {
      const nowhere = await call('list_user_variables', { ...inFlow, flowId: RUN });
      expect(await call('list_user_variables', { ...inFlow, flowId: OTHER_FLOW })).toEqual(nowhere);
      expect(nowhere).toEqual(FORBIDDEN);
      expect(events.map((e) => e.outcome)).toEqual(['forbidden', 'forbidden']);
      expect(secretRefs.listVariableNamesForFlow).not.toHaveBeenCalled();
    });

    it('internal_error with an id, and not a word of the error', async () => {
      components.listManifests.mockImplementationOnce(() => {
        throw new Error('password of the database is hunter2');
      });
      const answer = await call('list_categories', { organizationId: ORG });
      const { errorId } = (dataOf(answer) as { data: { errorId: string } }).data;
      expect(errorId).toMatch(UUID);
      expect(answer).toEqual(refusal({ code: -32000, message: 'internal error', data: { kind: 'internal', errorId } }));
      audited({ toolName: 'list_categories', outcome: 'internal_error', errorId });
    });

    it('takes what our code does not expect to be secret out of a result, but not the values of a run', async () => {
      secretRefs.listVariableNamesForFlow.mockResolvedValueOnce([{ variableName: 'V', value: 'plain', password: 'p', note: 'xoxb-1234567890-1234567890-MadeUpForThisTest' }]);
      const shown = JSON.stringify(dataOf(await call('list_user_variables', inFlow)));
      expect(shown).toContain(`"value":"${MARK}"`);
      expect(shown).not.toMatch(/plain|"p"|xoxb/);

      runInspector.getVertexOutput.mockResolvedValueOnce({ value: 'plain', apiKey: 'k-of-somebody' });
      const output = dataOf(await call('get_vertex_output', { ...inFlow, flowRunId: RUN, vertexId: 'v' })) as Record<string, unknown>;
      expect(output.value).toBe('plain');
      expect(JSON.stringify(output)).not.toContain('k-of-somebody');
    });

    it('dates arrive as text', async () => {
      expect(dataOf(await call('get_run_status', { ...inFlow, flowRunId: RUN }))).toMatchObject({ startedAt: '1970-01-01T00:00:00.000Z', finishedAt: null });
    });

    it('several calls in one request are answered and written down one by one', async () => {
      const answers = await messagesOf(await send([message('list_categories', { organizationId: ORG }, 1), message('nope', {}, 2), message('list_categories', {}, 3)]));
      expect(answers.map(({ id, result }) => [id, result?.isError ?? false]).sort()).toEqual([
        [1, false],
        [2, true],
        [3, true],
      ]);
      expect(events.map((e) => e.outcome).sort()).toEqual(['invalid_params', 'not_found', 'success']);
    });
  });

  it('60 messages in a minute for each person, also in batches', async () => {
    const batch = Array.from({ length: 10 }, (_, i) => message('list_categories', { organizationId: ORG }, i + 1));
    for (let i = 0; i < 6; i++) expect((await send(batch)).status).toBe(200);
    const refused = await send(message('list_categories', { organizationId: ORG }));
    expect([refused.status, refused.headers.get('retry-after')]).toEqual([429, expect.stringMatching(/^\d+$/)]);
    expect(events).toHaveLength(60);
    expect((await send(message('list_categories', { organizationId: ORG }), {}, tokenOf(`${user}-colleague`))).status).toBe(200);
  });

  describe('a client that leaves', () => {
    const request = () => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: headersOf(tokenOf(user)) });
      req.on('error', () => undefined);
      return req;
    };
    const until = async (done: () => boolean) => {
      while (!done()) await new Promise((resolve) => setTimeout(resolve, 10));
    };

    it('ends the call it waits for', async () => {
      runsQuery.getStatus.mockResolvedValue({ flowRunId: RUN, status: RunStatusENUM.RUNNING, hasError: false });
      const req = request();
      req.end(JSON.stringify(message('wait_for_run', { ...inFlow, flowRunId: RUN, timeoutMs: 60_000 })));
      await until(() => runsQuery.getStatus.mock.calls.length > 0);
      req.destroy();
      await until(() => events.length > 0); // the tool gives up as soon as its signal says so
      expect(events[0]).toMatchObject({ toolName: 'wait_for_run', outcome: 'success' });
      expect(events[0].durationMs).toBeLessThan(5_000);
    });

    it('during the checks gets nothing started', async () => {
      let letIn = (): void => undefined;
      const checks = jest.spyOn(app.get(UserService, { strict: false }), 'findActiveById').mockReturnValueOnce(new Promise((resolve) => (letIn = () => resolve({ tokenVersion: 1 } as never))));
      let left = false;
      (app.getHttpServer() as http.Server).once('request', (_req, res: http.ServerResponse) => res.once('close', () => (left = true)));
      const req = request();
      req.end(JSON.stringify(message('list_categories', { organizationId: ORG })));
      await until(() => checks.mock.calls.length > 0);
      req.destroy();
      await until(() => left);
      letIn();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(events).toEqual([]);
      expect(components.listManifests).not.toHaveBeenCalled();
    });
  });

  describe('bodies', () => {
    it('one above the limit of svc gets 413, one below it does not', async () => {
      const padded = (bytes: number) => message('list_categories', { organizationId: ORG, pad: 'x'.repeat(bytes) });
      expect((await send(padded(1024 * 1024))).status).toBe(413);
      expect((await send(padded(900 * 1024))).status).toBe(200);
    });

    it('one that is no JSON gets 415, and is not read, however long it is', async () => {
      const answer = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/mcp', headers: { ...headersOf(tokenOf(user)), 'content-type': 'text/plain', 'content-length': String(3 * 1024 * 1024) } }, (res) => {
          resolve(res.statusCode);
          req.destroy();
        });
        req.on('error', reject);
        req.write('only the beginning'); // the rest never comes, so whoever waits for it answers never
      });
      expect(answer).toBe(415);
    });
  });
});
