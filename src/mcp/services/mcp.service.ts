import { Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { McpToolDispatcher } from './mcp-tool-dispatcher.service.js';

@Injectable()
export class McpService {
  constructor(private readonly dispatcher: McpToolDispatcher) {}

  buildServer(req: Request): Server {
    const server = new Server({ name: 'kf-svc-mcp', version: '0.1.0' }, { capabilities: { tools: {} } });

    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.dispatcher.listForMcp(),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
      const result = await this.dispatcher.dispatch(req, request.params, signal);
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
