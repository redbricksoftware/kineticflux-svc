import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { McpServerLookupService } from './services/mcpServerLookup.service.js';

/**
 * OAuth 2.1 authorization-server + virtual-MCP-server resource module
 * (program C/D). Starts minimal — config readers + McpServerLookupService —
 * and grows to own OAuthClientService, OAuthTokenService,
 * OAuthAuthorizationService, the mcpAuthRouter mount, and the consent REST
 * API through the remaining program C tasks.
 */
@Module({
  imports: [TypeOrmModule.forFeature([McpServer]), TypeOrmModule.forFeature([McpServer], 'read')],
  providers: [McpServerLookupService],
  exports: [McpServerLookupService],
})
export class OauthModule {}
