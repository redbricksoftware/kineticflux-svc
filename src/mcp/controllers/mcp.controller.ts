import { Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpService } from '../services/mcp.service.js';
import { McpAuthBridgeGuard } from '../guards/mcp-auth-bridge.guard.js';
import { McpJwtAuthGuard } from '../guards/mcp-jwt.guard.js';
import { PerUserMcpThrottlerGuard } from '../guards/perUserMcp.throttler.guard.js';
import { answerNoServerStream } from '../shared/noServerStream.js';
import { Public } from '../../auth/decorators/public.decorator.js';

// The limit of 60 tool calls per minute and user is in PerUserMcpThrottlerGuard. The global guard, which
// counts per address, still runs first as a cheap pre-auth flood backstop.
@ApiResponse({ status: 401, description: 'Not Authorized.' })
@UseGuards(McpJwtAuthGuard, McpAuthBridgeGuard, PerUserMcpThrottlerGuard)
@Controller('mcp')
// Own auth (controller-scoped guard) or unauthenticated — exempt from the global auth pipeline.
@Public()
export class McpController {
  constructor(private readonly mcp: McpService) {}

  @ApiOperation({ summary: 'MCP JSON-RPC over HTTP — tool calls and list' })
  @ApiResponse({ status: 200, description: 'MCP JSON-RPC response.' })
  @ApiResponse({ status: 400, description: 'Malformed MCP request.' })
  @Post()
  async post(@Req() req: Request, @Res() res: Response): Promise<void> {
    if (res.destroyed) return; // the client left during the checks, and no 'close' will come any more
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = this.mcp.buildServer(req);
    // svc-20-F2: free Server+transport when the client disconnects so we don't
    // accumulate instances under sustained load (mirrors the SDK stateless example).
    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  @ApiOperation({ summary: 'MCP server stream — not offered' })
  @ApiResponse({ status: 405, description: 'This endpoint sends no messages of its own. Use POST.' })
  @Get()
  get(@Res() res: Response): void {
    answerNoServerStream(res);
  }
}
