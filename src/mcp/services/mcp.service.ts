import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { McpToolDispatcher } from './mcp-tool-dispatcher.service';

@Injectable()
export class McpService {
  constructor(private readonly dispatcher: McpToolDispatcher) {}

  buildServer(req: Request): Server {
    const server = new Server(
      { name: 'kf-svc-mcp', version: '0.1.0' },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.dispatcher.listForMcp(),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const result = await this.dispatcher.dispatch(req, request.params);
      if (result.isError && result.error) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(result.error) }],
        };
      }
      return { content: result.content ?? [] };
    });

    return server;
  }
}
