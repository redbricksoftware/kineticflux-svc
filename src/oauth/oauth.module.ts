import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthPendingAuthorization } from '@kineticflux/shared-dto/oauth/oauthPendingAuthorization.entity';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { OAuthConsentGrant } from '@kineticflux/shared-dto/oauth/oauthConsentGrant.entity';
import { McpServerLookupService } from './services/mcpServerLookup.service.js';
import { OAuthClientService } from './services/oauthClient.service.js';

const OAUTH_ENTITIES = [McpServer, OAuthClient, OAuthPendingAuthorization, OAuthAuthorizationCode, OAuthRefreshToken, OAuthConsentGrant];

/**
 * OAuth 2.1 authorization-server + virtual-MCP-server resource module
 * (program C/D). Registers both TypeORM connections (writer + 'read') for
 * all five OAuth entities plus McpServer up front so later program C tasks
 * (OAuthTokenService, OAuthAuthorizationService, the mcpAuthRouter mount,
 * the consent REST API) can inject any of them without touching this
 * forFeature wiring again.
 */
@Module({
  imports: [TypeOrmModule.forFeature(OAUTH_ENTITIES), TypeOrmModule.forFeature(OAUTH_ENTITIES, 'read')],
  providers: [McpServerLookupService, OAuthClientService],
  exports: [McpServerLookupService, OAuthClientService],
})
export class OauthModule {}
