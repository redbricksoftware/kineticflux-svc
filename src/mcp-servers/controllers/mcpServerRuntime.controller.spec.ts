// svc/src/mcp-servers/controllers/mcpServerRuntime.controller.spec.ts
import { jest as jestEsm } from '@jest/globals';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import type { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import type { McpActor } from '../../oauth/oauth.types.js';
import type { ResolvedTool } from '../services/mcpServerToolset.service.js';
import type { McpCallResult } from '../services/mcpServerDispatch.service.js';

// ── ESM mocks: the SDK transport + server classes. We fake just enough surface
// (constructor-arg capture, setRequestHandler capture-by-schema, connect/close
// spies) to drive the controller's wiring without a real HTTP socket — mirrors
// this repo's jest.unstable_mockModule convention for ESM.
interface CapturedTransport {
  opts: unknown;
  handleRequest: jest.Mock;
  close: jest.Mock;
}
interface CapturedServer {
  info: unknown;
  options: unknown;
  handlers: Map<unknown, (request: unknown) => unknown>;
  setRequestHandler: jest.Mock;
  connect: jest.Mock;
  close: jest.Mock;
}

const transportInstances: CapturedTransport[] = [];
const serverInstances: CapturedServer[] = [];

class FakeTransport {
  opts: unknown;
  handleRequest = jest.fn((..._args: unknown[]) => Promise.resolve(undefined));
  close = jest.fn(() => Promise.resolve(undefined));
  constructor(opts: unknown) {
    this.opts = opts;
    transportInstances.push(this);
  }
}

class FakeServer {
  info: unknown;
  options: unknown;
  handlers = new Map<unknown, (request: unknown) => unknown>();
  setRequestHandler = jest.fn((schema: unknown, handler: (request: unknown) => unknown) => {
    this.handlers.set(schema, handler);
  });
  connect = jest.fn(() => Promise.resolve(undefined));
  close = jest.fn(() => Promise.resolve(undefined));
  constructor(info: unknown, options: unknown) {
    this.info = info;
    this.options = options;
    serverInstances.push(this);
  }
}

jestEsm.unstable_mockModule('@modelcontextprotocol/sdk/server/streamableHttp.js', () => ({
  StreamableHTTPServerTransport: FakeTransport,
}));
jestEsm.unstable_mockModule('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: FakeServer,
}));

const { ListToolsRequestSchema, CallToolRequestSchema, McpError } = await import('@modelcontextprotocol/sdk/types.js');
const { McpServerRuntimeController } = await import('./mcpServerRuntime.controller.js');

// --- fixtures -------------------------------------------------------------

const ORG = '11111111-1111-4111-8111-111111111111';
const SERVER_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const CLIENT_ID = '44444444-4444-4444-8444-444444444444';
const RUN_ID = '55555555-5555-4555-8555-555555555555';
const SLUG = 'hr-tools';

function makeServerRow(overrides: Partial<McpServer> = {}): McpServer {
  return { mcpServerId: SERVER_ID, organizationId: ORG, slug: SLUG, syncTimeoutMs: 30000, ...overrides } as McpServer;
}
function makeUserActor(overrides: Partial<McpActor> = {}): McpActor {
  return { kind: 'user', userId: USER_ID, clientId: CLIENT_ID, organizationId: ORG, mcpServerId: SERVER_ID, scopes: [], ...overrides };
}
function makeTool(overrides: Partial<ResolvedTool> = {}): ResolvedTool {
  return { toolName: 'greet', description: 'Greeter', inputSchema: { type: 'object' }, flowId: 'flow-1', publishedVersionId: 'ver-1', ...overrides };
}

// `actor` defaults to a user actor when omitted. Pass the literal `null`
// (NOT `undefined` — a default parameter still applies to an explicit
// `undefined` argument) to build a request with no `mcpActor` at all, e.g. to
// exercise the guard-chain-bypass fail-closed branch.
function makeReqRes(actor: McpActor | null = makeUserActor()): { req: Request & { mcpActor?: McpActor }; res: Response; closeHandlers: Array<() => void> } {
  const closeHandlers: Array<() => void> = [];
  const req = {
    mcpActor: actor ?? undefined,
    params: { orgId: ORG, slug: SLUG },
    body: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
  } as unknown as Request & { mcpActor?: McpActor };
  const res = {
    on: jest.fn((event: string, cb: () => void) => {
      if (event === 'close') closeHandlers.push(cb);
    }),
  } as unknown as Response;
  return { req, res, closeHandlers };
}

function build() {
  const serverLookup = { findByIdInOrg: jest.fn((): Promise<McpServer | null> => Promise.resolve(makeServerRow())) };
  const toolset = { resolveToolset: jest.fn(() => Promise.resolve([makeTool()])) };
  const dispatch = {
    // SVC-SEC-055: tools/list authorizes the actor via authorizeReadOnly before enumerating
    // the toolset. Default: authorized (null). A denial returns a jsonRpcError McpCallResult.
    authorizeReadOnly: jest.fn((): Promise<McpCallResult | null> => Promise.resolve(null)),
    dispatchToolCall: jest.fn((): Promise<McpCallResult> => Promise.resolve({ isError: false, content: [{ type: 'text', text: '{}' }] })),
    getRunResult: jest.fn((): Promise<McpCallResult> => Promise.resolve({ isError: false, content: [{ type: 'text', text: '{}' }] })),
    listFlows: jest.fn((): Promise<McpCallResult> => Promise.resolve({ isError: false, content: [{ type: 'text', text: '[]' }] })),
    listRuns: jest.fn((): Promise<McpCallResult> => Promise.resolve({ isError: false, content: [{ type: 'text', text: '[]' }] })),
  };
  const controller = new McpServerRuntimeController(serverLookup as never, toolset as never, dispatch as never);
  return { controller, serverLookup, toolset, dispatch };
}

beforeEach(() => {
  transportInstances.length = 0;
  serverInstances.length = 0;
});

// --- suite ------------------------------------------------------------------

describe('McpServerRuntimeController', () => {
  describe('POST — stateless transport', () => {
    it('builds a stateless transport (sessionIdGenerator: undefined) and connects a fresh Server', async () => {
      const { controller } = build();
      const { req, res } = makeReqRes();

      await controller.post(req, res);

      expect(transportInstances).toHaveLength(1);
      expect(transportInstances[0].opts).toEqual({ sessionIdGenerator: undefined });
      expect(serverInstances).toHaveLength(1);
      expect(serverInstances[0].connect).toHaveBeenCalledWith(transportInstances[0]);
    });

    it('forwards the request body as the third handleRequest arg', async () => {
      const { controller } = build();
      const { req, res } = makeReqRes();

      await controller.post(req, res);

      expect(transportInstances[0].handleRequest).toHaveBeenCalledWith(req, res, req.body);
    });

    it('wires res.on(close) to close both the transport and the server', async () => {
      const { controller } = build();
      const { req, res, closeHandlers } = makeReqRes();

      await controller.post(req, res);
      expect(closeHandlers).toHaveLength(1);
      closeHandlers[0]();

      expect(transportInstances[0].close).toHaveBeenCalledTimes(1);
      expect(serverInstances[0].close).toHaveBeenCalledTimes(1);
    });

    it('loads the McpServer row via McpServerLookupService.findByIdInOrg(actor.mcpServerId, actor.organizationId)', async () => {
      const { controller, serverLookup } = build();
      const { req, res } = makeReqRes();

      await controller.post(req, res);

      expect(serverLookup.findByIdInOrg).toHaveBeenCalledWith(SERVER_ID, ORG);
    });
  });

  describe('loadContext — fail-closed branches', () => {
    it('throws UnauthorizedException (not a raw crash) when req.mcpActor is missing (guard-chain bypass)', async () => {
      const { controller } = build();
      const { req, res } = makeReqRes(null);

      await expect(controller.post(req, res)).rejects.toBeInstanceOf(UnauthorizedException);
      // Fails BEFORE ever touching the SDK transport/server.
      expect(transportInstances).toHaveLength(0);
      expect(serverInstances).toHaveLength(0);
    });

    it('throws NotFoundException (not a raw crash) when McpServerLookupService.findByIdInOrg resolves null', async () => {
      const { controller, serverLookup } = build();
      serverLookup.findByIdInOrg.mockResolvedValueOnce(null);
      const { req, res } = makeReqRes();

      await expect(controller.post(req, res)).rejects.toBeInstanceOf(NotFoundException);
      expect(transportInstances).toHaveLength(0);
      expect(serverInstances).toHaveLength(0);
    });
  });

  describe('GET — SSE / capability negotiation', () => {
    it('omits the body arg to handleRequest (lets the SDK emit its own 405)', async () => {
      const { controller } = build();
      const { req, res } = makeReqRes();

      await controller.get(req, res);

      // toHaveBeenCalledWith checks the exact argument list — a 3-arg call
      // (with a body, like POST) would fail this even without a separate
      // length assertion.
      expect(transportInstances[0].handleRequest).toHaveBeenCalledWith(req, res);
      expect(transportInstances[0].handleRequest).toHaveBeenCalledTimes(1);
    });

    it('still builds a stateless transport + connects a Server', async () => {
      const { controller } = build();
      const { req, res } = makeReqRes();

      await controller.get(req, res);

      expect(transportInstances[0].opts).toEqual({ sessionIdGenerator: undefined });
      expect(serverInstances[0].connect).toHaveBeenCalledWith(transportInstances[0]);
    });

    it('wires res.on(close) to close both the transport and the server (symmetric with POST)', async () => {
      const { controller } = build();
      const { req, res, closeHandlers } = makeReqRes();

      await controller.get(req, res);
      expect(closeHandlers).toHaveLength(1);
      closeHandlers[0]();

      expect(transportInstances[0].close).toHaveBeenCalledTimes(1);
      expect(serverInstances[0].close).toHaveBeenCalledTimes(1);
    });
  });

  describe('tools/list handler', () => {
    it('returns the resolved toolset plus the kf_get_run_result tool def', async () => {
      const { controller, toolset } = build();
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const handler = serverInstances[0].handlers.get(ListToolsRequestSchema)!;
      const result = (await handler({})) as { tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> };

      expect(toolset.resolveToolset).toHaveBeenCalledWith(expect.objectContaining({ mcpServerId: SERVER_ID }));
      expect(result.tools).toHaveLength(4);
      expect(result.tools[0]).toEqual({ name: 'greet', description: 'Greeter', inputSchema: { type: 'object' } });
      const runResultDef = result.tools.find((t) => t.name === MCP_GET_RUN_RESULT_TOOL);
      expect(runResultDef).toBeDefined();
      expect(runResultDef!.inputSchema).toMatchObject({ type: 'object', required: ['runId'] });
    });

    // SVC-SEC-055: tools/list must run the SAME live actor authorization that tools/call does.
    // The MCP OAuth token carries only scopes and can outlive a permission revocation, so a
    // de-permissioned user must not be able to enumerate the server's flow-as-tools.
    it('SVC-SEC-055: authorizes the actor (live denyUserActor re-check) before enumerating the toolset', async () => {
      const { controller, dispatch } = build();
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const handler = serverInstances[0].handlers.get(ListToolsRequestSchema)!;
      await handler({});
      expect(dispatch.authorizeReadOnly).toHaveBeenCalledWith(expect.objectContaining({ kind: 'user', userId: USER_ID }), expect.objectContaining({ mcpServerId: SERVER_ID }));
    });

    it('SVC-SEC-055: denies tools/list (throws McpError) when the live authorization fails, without resolving the toolset', async () => {
      const { controller, dispatch, toolset } = build();
      dispatch.authorizeReadOnly.mockResolvedValueOnce({ isError: true, jsonRpcError: { code: -32000, message: 'forbidden', data: { kind: 'forbidden' } } });
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const handler = serverInstances[0].handlers.get(ListToolsRequestSchema)!;
      await expect(handler({})).rejects.toBeInstanceOf(McpError);
      expect(toolset.resolveToolset).not.toHaveBeenCalled();
    });
  });

  describe('tools/call handler', () => {
    it('routes an ordinary tool name to McpServerDispatchService.dispatchToolCall', async () => {
      const { controller, dispatch } = build();
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const handler = serverInstances[0].handlers.get(CallToolRequestSchema)!;
      await handler({ params: { name: 'greet', arguments: { foo: 'bar' } } });

      expect(dispatch.dispatchToolCall).toHaveBeenCalledWith(expect.objectContaining({ kind: 'user', userId: USER_ID }), expect.objectContaining({ mcpServerId: SERVER_ID }), 'greet', { foo: 'bar' });
      expect(dispatch.getRunResult).not.toHaveBeenCalled();
    });

    it('routes MCP_GET_RUN_RESULT_TOOL to McpServerDispatchService.getRunResult', async () => {
      const { controller, dispatch } = build();
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const handler = serverInstances[0].handlers.get(CallToolRequestSchema)!;
      await handler({ params: { name: MCP_GET_RUN_RESULT_TOOL, arguments: { runId: RUN_ID } } });

      expect(dispatch.getRunResult).toHaveBeenCalledWith(expect.objectContaining({ kind: 'user', userId: USER_ID }), expect.objectContaining({ mcpServerId: SERVER_ID }), RUN_ID);
      expect(dispatch.dispatchToolCall).not.toHaveBeenCalled();
    });

    it('maps a successful McpCallResult to { content, isError }', async () => {
      const { controller, dispatch } = build();
      dispatch.dispatchToolCall.mockResolvedValueOnce({ isError: false, content: [{ type: 'text', text: '{"ok":true}' }] });
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const handler = serverInstances[0].handlers.get(CallToolRequestSchema)!;
      const result = (await handler({ params: { name: 'greet', arguments: {} } })) as { content: unknown; isError: boolean };

      expect(result).toEqual({ content: [{ type: 'text', text: '{"ok":true}' }], isError: false });
    });

    it('throws McpError when the McpCallResult carries a jsonRpcError', async () => {
      const { controller, dispatch } = build();
      dispatch.dispatchToolCall.mockResolvedValueOnce({ isError: true, jsonRpcError: { code: -32601, message: 'unknown tool: bogus' } });
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const handler = serverInstances[0].handlers.get(CallToolRequestSchema)!;
      await expect(handler({ params: { name: 'bogus', arguments: {} } })).rejects.toMatchObject(new McpError(-32601, 'unknown tool: bogus'));
    });

    it('preserves jsonRpcError.data on the thrown McpError', async () => {
      const { controller, dispatch } = build();
      dispatch.dispatchToolCall.mockResolvedValueOnce({ isError: true, jsonRpcError: { code: -32000, message: 'internal error', data: { kind: 'internal', errorId: 'e-1' } } });
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const handler = serverInstances[0].handlers.get(CallToolRequestSchema)!;
      try {
        await handler({ params: { name: 'greet', arguments: {} } });
        throw new Error('expected handler to reject');
      } catch (err) {
        expect(err).toBeInstanceOf(McpError);
        expect((err as InstanceType<typeof McpError>).code).toBe(-32000);
        expect((err as InstanceType<typeof McpError>).data).toEqual({ kind: 'internal', errorId: 'e-1' });
      }
    });
  });

  describe('tools/list — companion tools present', () => {
    it('includes kf_list_flows and kf_list_runs in the tool list alongside kf_get_run_result', async () => {
      const { controller } = build();
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const server = serverInstances[0];
      const listHandler = server.handlers.get(ListToolsRequestSchema);
      expect(listHandler).toBeDefined();
      const result = (await listHandler!({})) as { tools: Array<{ name: string }> };
      const names = result.tools.map((t) => t.name);
      expect(names).toContain(MCP_GET_RUN_RESULT_TOOL);
      expect(names).toContain(MCP_LIST_FLOWS_TOOL);
      expect(names).toContain(MCP_LIST_RUNS_TOOL);
    });
  });

  describe('tools/call — routing for new companion tools', () => {
    it('routes kf_list_flows to dispatch.listFlows', async () => {
      const { controller, dispatch } = build();
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const server = serverInstances[0];
      const callHandler = server.handlers.get(CallToolRequestSchema);
      await callHandler!({ params: { name: MCP_LIST_FLOWS_TOOL, arguments: {} } });
      expect(dispatch.listFlows).toHaveBeenCalledTimes(1);
      expect(dispatch.dispatchToolCall).not.toHaveBeenCalled();
    });

    it('routes kf_list_runs to dispatch.listRuns with parsed minutesAgo', async () => {
      const { controller, dispatch } = build();
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const server = serverInstances[0];
      const callHandler = server.handlers.get(CallToolRequestSchema);
      await callHandler!({ params: { name: MCP_LIST_RUNS_TOOL, arguments: { minutesAgo: 30 } } });
      expect(dispatch.listRuns).toHaveBeenCalledWith(expect.any(Object), expect.any(Object), 30);
      expect(dispatch.dispatchToolCall).not.toHaveBeenCalled();
    });

    it('passes undefined minutesAgo to listRuns when argument is absent', async () => {
      const { controller, dispatch } = build();
      const { req, res } = makeReqRes();
      await controller.post(req, res);

      const server = serverInstances[0];
      const callHandler = server.handlers.get(CallToolRequestSchema);
      await callHandler!({ params: { name: MCP_LIST_RUNS_TOOL, arguments: {} } });
      expect(dispatch.listRuns).toHaveBeenCalledWith(expect.any(Object), expect.any(Object), undefined);
    });
  });
});
