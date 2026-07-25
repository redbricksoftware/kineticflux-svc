// svc/src/mcp-servers/controllers/mcpServerRuntime.controller.ts
import { Controller, Get, NotFoundException, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { MCP_GET_RUN_RESULT_TOOL, MCP_LIST_FLOWS_TOOL, MCP_LIST_RUNS_TOOL } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.constants';
import { Public } from '../../auth/decorators/public.decorator.js';
import { McpOAuthGuard } from '../../oauth/guards/mcpOAuth.guard.js';
import { McpServerLookupService } from '../../oauth/services/mcpServerLookup.service.js';
import type { McpActor } from '../../oauth/oauth.types.js';
import { McpServerToolsetService, type ResolvedTool } from '../services/mcpServerToolset.service.js';
import { McpServerDispatchService, type McpCallResult } from '../services/mcpServerDispatch.service.js';
import { PerActorMcpThrottlerGuard } from '../guards/perActorMcp.throttler.guard.js';

// 60 MCP requests per minute per actor — same budget/rationale as the Assist
// MCP endpoint (mcp.controller.ts). Kept as its own const (rather than reusing
// Assist's) because virtual-server call volume/abuse posture may need to
// diverge later; today the numbers happen to match.
const MCP_SERVER_THROTTLE = { default: { ttl: 60_000, limit: 60 } } as const;

/** SDK tool-def shape advertised alongside the resolved flow-as-tool set. */
interface SdkToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The companion polling tool every virtual MCP server advertises (spec D §5/§7). */
const GET_RUN_RESULT_TOOL_DEF: SdkToolDef = {
  name: MCP_GET_RUN_RESULT_TOOL,
  description: 'Poll for the result of a previously dispatched flow run that has not yet finished synchronously.',
  inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] },
};

const LIST_FLOWS_TOOL_DEF: SdkToolDef = {
  name: MCP_LIST_FLOWS_TOOL,
  description: 'List the tools exposed on this MCP server with their input field shapes.',
  inputSchema: { type: 'object', properties: {} },
};

const LIST_RUNS_TOOL_DEF: SdkToolDef = {
  name: MCP_LIST_RUNS_TOOL,
  description: 'List recent flow runs on this server. Use minutesAgo (default 60, max 1440) to control how far back to look.',
  inputSchema: {
    type: 'object',
    properties: {
      minutesAgo: { type: 'number', description: 'How far back to look in minutes. Default: 60. Max: 1440.' },
    },
  },
};

interface RequestWithActor extends Request {
  mcpActor?: McpActor;
}

function toSdkTool(t: ResolvedTool): SdkToolDef {
  return { name: t.toolName, description: t.description, inputSchema: t.inputSchema };
}

/**
 * Extract `runId` from `kf_get_run_result` call arguments. A non-string value
 * (missing, wrong type) yields `''` — `McpServerDispatchService.getRunResult`
 * already validates via `isUUID` and returns a uniform not-found for anything
 * malformed, so no stringification of an arbitrary `unknown` is needed here.
 */
function readRunId(args: Record<string, unknown>): string {
  const raw = args['runId'];
  return typeof raw === 'string' ? raw : '';
}

/**
 * Virtual MCP server runtime endpoint (program D task 8) — the flow-as-tool
 * transport surface at `/organizations/:orgId/mcp/:slug`. Mirrors the Assist
 * MCP controller's stateless per-request transport pattern EXACTLY
 * (`mcp.controller.ts`): a fresh `StreamableHTTPServerTransport` +
 * `Server` per request, freed on `res.on('close')`.
 *
 * Auth is entirely delegated to program C's `McpOAuthGuard`, which verifies
 * the OAuth 2.1 bearer token and attaches the authenticated principal at
 * `req.mcpActor`. `PerActorMcpThrottlerGuard` runs after it so the throttle
 * bucket is keyed by that principal, not by IP. This controller does no
 * authorization itself — it loads the full `McpServer` row (the guard already
 * proved enabled + authorized; `findByIdInOrg` just fetches the row this
 * request's `tools/list`/`tools/call` need) and delegates every business
 * decision to `McpServerToolsetService`/`McpServerDispatchService`.
 */
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@UseGuards(McpOAuthGuard, PerActorMcpThrottlerGuard)
@Controller('organizations/:orgId/mcp/:slug')
// Own auth (controller-scoped McpOAuthGuard) — exempt from the global JWT pipeline.
@Public()
export class McpServerRuntimeController {
  constructor(
    private readonly serverLookup: McpServerLookupService,
    private readonly toolset: McpServerToolsetService,
    private readonly dispatch: McpServerDispatchService,
  ) {}

  @ApiOperation({ summary: 'Virtual MCP server — JSON-RPC over HTTP (tools/list, tools/call)' })
  @ApiResponse({ status: 200, description: 'MCP JSON-RPC response.' })
  @ApiResponse({ status: 400, description: 'Malformed MCP request.' })
  @Throttle(MCP_SERVER_THROTTLE)
  @Post()
  async post(@Req() req: RequestWithActor, @Res() res: Response): Promise<void> {
    const { actor, server } = await this.loadContext(req);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const mcpServer = this.buildServer(actor, server);
    // svc-20-F2 pattern (mcp.controller.ts): free Server+transport on disconnect
    // so per-request instances don't accumulate under sustained load.
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void mcpServer.close().catch(() => undefined);
    });
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  @ApiOperation({ summary: 'Virtual MCP server SSE stream — long-poll or capability negotiation' })
  @ApiResponse({ status: 200, description: 'MCP SSE stream established.' })
  @ApiResponse({ status: 400, description: 'Malformed MCP request.' })
  @Throttle(MCP_SERVER_THROTTLE)
  @Get()
  async get(@Req() req: RequestWithActor, @Res() res: Response): Promise<void> {
    const { actor, server } = await this.loadContext(req);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const mcpServer = this.buildServer(actor, server);
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void mcpServer.close().catch(() => undefined);
    });
    await mcpServer.connect(transport);
    // Body arg deliberately omitted — the SDK transport treats a bodyless GET
    // as unsupported and emits its own 405. Do NOT hand-write that response.
    await transport.handleRequest(req, res);
  }

  /**
   * `McpOAuthGuard` always runs first and either throws (401/403) or attaches
   * `req.mcpActor`, so a missing actor here would mean the guard chain was
   * bypassed — fail closed rather than proceed with an unauthenticated call.
   * The server row is loaded fresh per request (not cached on the actor) so a
   * mode/slug/timeout change takes effect on the very next call.
   */
  private async loadContext(req: RequestWithActor): Promise<{ actor: McpActor; server: McpServer }> {
    const actor = req.mcpActor;
    if (!actor) throw new UnauthorizedException('missing mcp actor');
    const server = await this.serverLookup.findByIdInOrg(actor.mcpServerId, actor.organizationId);
    if (!server) throw new NotFoundException('mcp server not found');
    return { actor, server };
  }

  private buildServer(actor: McpActor, server: McpServer): Server {
    const mcpServer = new Server({ name: `kf-mcp-server:${server.slug}`, version: '1.0.0' }, { capabilities: { tools: {} } });

    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: await this.listTools(actor, server),
    }));

    mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => this.callTool(actor, server, request.params));

    return mcpServer;
  }

  private async listTools(actor: McpActor, server: McpServer): Promise<SdkToolDef[]> {
    // SVC-SEC-055: re-check the actor's LIVE permissions before enumerating the toolset.
    // tools/list previously skipped the denyUserActor check that tools/call enforces, so a
    // user whose FLOW_EXECUTE was revoked (or who was removed from the org) after the OAuth
    // token was issued could still enumerate every flow-as-tool (names + input schemas). The
    // enumeration must require the same FLOW_EXECUTE + membership that calling the tools does.
    const denied = await this.dispatch.authorizeReadOnly(actor, server);
    if (denied?.jsonRpcError) {
      throw new McpError(denied.jsonRpcError.code, denied.jsonRpcError.message, denied.jsonRpcError.data);
    }
    const tools = await this.toolset.resolveToolset(server);
    return [...tools.map(toSdkTool), GET_RUN_RESULT_TOOL_DEF, LIST_FLOWS_TOOL_DEF, LIST_RUNS_TOOL_DEF];
  }

  private async callTool(actor: McpActor, server: McpServer, params: { name: string; arguments?: Record<string, unknown> }): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const args = params.arguments ?? {};
    let result: McpCallResult;
    if (params.name === MCP_GET_RUN_RESULT_TOOL) {
      result = await this.dispatch.getRunResult(actor, server, readRunId(args));
    } else if (params.name === MCP_LIST_FLOWS_TOOL) {
      result = await this.dispatch.listFlows(actor, server);
    } else if (params.name === MCP_LIST_RUNS_TOOL) {
      const minutesAgo = typeof args['minutesAgo'] === 'number' ? args['minutesAgo'] : undefined;
      result = await this.dispatch.listRuns(actor, server, minutesAgo);
    } else {
      result = await this.dispatch.dispatchToolCall(actor, server, params.name, args);
    }

    if (result.jsonRpcError) {
      throw new McpError(result.jsonRpcError.code, result.jsonRpcError.message, result.jsonRpcError.data);
    }
    return { content: result.content ?? [], isError: result.isError };
  }
}
