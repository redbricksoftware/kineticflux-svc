import { Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpService } from '../services/mcp.service.js';
import { McpAuthBridgeGuard } from '../guards/mcp-auth-bridge.guard.js';
import { McpJwtAuthGuard } from '../guards/mcp-jwt.guard.js';
import { Public } from '../../auth/decorators/public.decorator.js';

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

  @Get()
  async get(@Req() req: Request, @Res() res: Response): Promise<void> {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = this.mcp.buildServer(req);
    await server.connect(transport);
    await transport.handleRequest(req, res);
  }
}
