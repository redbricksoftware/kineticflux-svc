import { Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpService } from '../services/mcp.service.js';
import { McpAuthBridgeGuard } from '../guards/mcp-auth-bridge.guard.js';
import { McpJwtAuthGuard } from '../guards/mcp-jwt.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// 60 MCP requests per minute per IP. MCP tool calls can drive downstream
// service reads and fan-out LLM work. An uncapped endpoint is a path to
// abuse under valid JWT. Sec AS1 W10.
//
// TODO(AS1-FU2): Switch to a PerUserMcpThrottlerGuard (keyed by req.user.sub,
// mirroring connectors/guards/perUserVendor.throttler.guard.ts) so a single
// attacker behind a proxy can't exhaust co-tenants' shared IP bucket. Deferred
// because it requires a new guard class + McpModule wiring — not trivial in place.
const MCP_THROTTLE = { default: { ttl: 60_000, limit: 60 } } as const;

@ApiResponse({ status: 401, description: 'Not Authorized.' })
@UseGuards(McpJwtAuthGuard, McpAuthBridgeGuard)
@Controller('mcp')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class McpController {
  constructor(private readonly mcp: McpService) {}

  @ApiOperation({ summary: 'MCP JSON-RPC over HTTP — tool calls and list' })
  @ApiResponse({ status: 200, description: 'MCP JSON-RPC response.' })
  @ApiResponse({ status: 400, description: 'Malformed MCP request.' })
  @Throttle(MCP_THROTTLE)
  @Post()
  async post(@Req() req: Request, @Res() res: Response): Promise<void> {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = this.mcp.buildServer(req);
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  @ApiOperation({ summary: 'MCP SSE stream — long-poll or capability negotiation' })
  @ApiResponse({ status: 200, description: 'MCP SSE stream established.' })
  @ApiResponse({ status: 400, description: 'Malformed MCP request.' })
  @Throttle(MCP_THROTTLE)
  @Get()
  async get(@Req() req: Request, @Res() res: Response): Promise<void> {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = this.mcp.buildServer(req);
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }
}
