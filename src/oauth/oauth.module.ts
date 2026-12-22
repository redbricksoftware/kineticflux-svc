import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtModule } from '@nestjs/jwt';
import { ScheduleModule } from '@nestjs/schedule';
import { McpServer } from '@kineticflux/shared-dto/mcp-server/mcpServer.entity';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthPendingAuthorization } from '@kineticflux/shared-dto/oauth/oauthPendingAuthorization.entity';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { OAuthConsentGrant } from '@kineticflux/shared-dto/oauth/oauthConsentGrant.entity';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { OrganizationModule } from '../organization/organization.module.js';
import { MembershipService } from '../organization/services/membership.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { McpServerLookupService } from './services/mcpServerLookup.service.js';
import { OAuthClientService } from './services/oauthClient.service.js';
import { OAuthTokenService } from './services/oauthToken.service.js';
import { OAuthAuthorizationService } from './services/oauthAuthorization.service.js';
import { KfOAuthClientsStore } from './provider/kfOAuthClientsStore.js';
import { KfOAuthServerProvider } from './provider/kfOAuthServerProvider.js';
import { ConnectedAppsService } from './services/connectedApps.service.js';
import { ConnectedAppsController, OrganizationConnectedAppsController } from './controllers/connectedApps.controller.js';
import { OAuthConsentController } from './controllers/oauthConsent.controller.js';
import { ProtectedResourceMetadataController } from './controllers/protectedResourceMetadata.controller.js';
import { McpOAuthGuard } from './guards/mcpOAuth.guard.js';
import { OauthAuditService } from './services/oauthAudit.service.js';
import { OauthGcService } from './services/oauthGc.service.js';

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
  imports: [
    TypeOrmModule.forFeature(OAUTH_ENTITIES),
    TypeOrmModule.forFeature(OAUTH_ENTITIES, 'read'),
    // JwtModule with no ambient secret — OAuthTokenService always passes the
    // dedicated MCP_OAUTH_SIGNING_SECRET explicitly on sign AND verify, so no
    // default secret is ever used. (EventEmitter2 for KFEventEmitterV2 comes
    // from the global EventEmitterModule.forRoot() in app.module.)
    JwtModule.register({}),
    // ScheduleModule powers OauthGcService's daily @Cron sweep (cluster-leased via
    // the @Global SharedModule's RedisLeaderLockService). forRoot() is the same
    // per-feature-module convention every other cron host (auth, artifacts, …) uses.
    ScheduleModule.forRoot(),
    // OrganizationModule provides MembershipService (re-exposed below under the
    // 'MembershipService' string token, mirroring McpModule) — OAuthAuthorizationService
    // uses it to confirm active org membership before serving/approving consent.
    OrganizationModule,
    // AuthModule exports UserService, which KfOAuthServerProvider injects to read
    // the token owner's current `tokenVersion` when minting user access tokens.
    AuthModule,
  ],
  controllers: [
    // Consent REST API (Task 10) — the web consent page's backend, and the
    // RFC 9728 protected-resource-metadata discovery endpoint for spec D's
    // virtual MCP servers. Both live at ROOT; svc has no global prefix.
    OAuthConsentController,
    ConnectedAppsController,
    OrganizationConnectedAppsController,
    ProtectedResourceMetadataController,
  ],
  providers: [
    McpServerLookupService,
    OAuthClientService,
    OAuthTokenService,
    OAuthAuthorizationService,
    ConnectedAppsService,
    // SDK bridge (task 8): the store + provider that adapt the services above to
    // the MCP SDK's OAuthRegisteredClientsStore / OAuthServerProvider contracts,
    // driven by the task-9 mcpAuthRouter.
    KfOAuthClientsStore,
    KfOAuthServerProvider,
    // Resource-side access-token verification guard (task 11) — spec D mounts it
    // in front of every virtual MCP server endpoint.
    McpOAuthGuard,
    KFEventEmitterV2,
    // Audit sink (task 12) — the single choke point the client/authorization/token
    // services + provider + client_credentials branch emit through, enforcing
    // payload hygiene. OauthGcService is the daily @Cron garbage collector.
    OauthAuditService,
    OauthGcService,
    { provide: 'MembershipService', useExisting: MembershipService },
  ],
  // Everything spec D consumes off this module: the guard plus the three
  // services it (and D's controllers) read at resource time.
  exports: [McpOAuthGuard, McpServerLookupService, OAuthClientService, OAuthTokenService, OAuthAuthorizationService, KfOAuthClientsStore, KfOAuthServerProvider],
})
export class OauthModule {}
