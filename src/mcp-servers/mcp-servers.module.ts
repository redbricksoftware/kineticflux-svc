import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerFlow } from '@kineticflux/shared-dto/mcp-server/mcpServerFlow.entity';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowVersion } from '@kineticflux/shared-dto/runs/flowVersion.entity';
import { OauthModule } from '../oauth/oauth.module.js';
import { McpServerToolsetService } from './services/mcpServerToolset.service.js';

/**
 * Program D (virtual MCP servers / flow-as-tool) management module —
 * skeleton (task 3) plus the toolset derivation service (task 4).
 * Services/controllers land in later program D tasks; this wiring exists
 * now so `McpServerFlow` (writer + 'read') is available to inject the
 * moment they do.
 *
 * `McpServer`, `FlowRun`, `Flow`, `FlowVersion` are read-only here
 * (list/attribution/toolset-derivation queries); `OauthModule` is imported
 * for its exported `McpServerLookupService` (server-by-slug resolution)
 * that later tasks' controllers will consume.
 */
@Module({
  imports: [TypeOrmModule.forFeature([McpServerFlow]), TypeOrmModule.forFeature([McpServerFlow, McpServer, FlowRun, Flow, FlowVersion], 'read'), OauthModule],
  providers: [McpServerToolsetService],
  controllers: [],
  exports: [McpServerToolsetService],
})
export class McpServersModule {}
