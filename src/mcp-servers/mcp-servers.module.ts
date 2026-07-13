import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { OauthModule } from '../oauth/oauth.module.js';

/**
 * Program D (virtual MCP servers / flow-as-tool) management module —
 * skeleton only (task 3). Services/controllers land in later program D
 * tasks; this wiring exists now so `McpServerFlow` (writer + 'read') is
 * available to inject the moment they do.
 *
 * `McpServer` + `FlowRun` are read-only here (list/attribution queries);
 * `OauthModule` is imported for its exported `McpServerLookupService`
 * (server-by-slug resolution) that later tasks' controllers will consume.
 */
@Module({
  imports: [TypeOrmModule.forFeature([McpServerFlow]), TypeOrmModule.forFeature([McpServerFlow, McpServer, FlowRun], 'read'), OauthModule],
  providers: [],
  controllers: [],
})
export class McpServersModule {}
