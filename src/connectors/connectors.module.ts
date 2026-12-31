import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { defaultRedisUrl, makeRedisClient } from '../shared/redisClientFactory.js';
import { SHARED_REDIS_COMMAND_TIMEOUT_MS } from '../shared/shared.constants.js';
import { Connector, ConnectorInstance, ConnectorInstanceUsage, FlowRun, FlowVersion, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { DependencyGraphModule } from '../dependency-graph/dependencyGraph.module.js';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { IB_REDIS_CLIENT } from '../runEvents/services/runEvents.service.js';
import { ConnectorCatalogController } from './controllers/connectorCatalog.controller.js';
import { ConnectorInstanceController } from './controllers/connectorInstance.controller.js';
import { ConnectorInstanceInternalController } from './internal/connectorInstanceInternal.controller.js';
import { SlackOauthController } from './controllers/slackOauth.controller.js';
import { GoogleOauthController } from './controllers/googleOauth.controller.js';
import { ZendeskOauthController } from './controllers/zendeskOauth.controller.js';
import { AirtableOauthController } from './controllers/airtableOauth.controller.js';
import { NotionOauthController } from './controllers/notionOauth.controller.js';
import { IntercomOauthController } from './controllers/intercomOauth.controller.js';
import { ShopifyOauthController } from './controllers/shopifyOauth.controller.js';
import { JiraOauthController } from './controllers/jiraOauth.controller.js';
import { OutreachOauthController } from './controllers/outreachOauth.controller.js';
import { LinearOauthController } from './controllers/linearOauth.controller.js';
import { MicrosoftOauthController } from './m365/microsoft-oauth.controller.js';
import { PowerBiOauthController } from './controllers/powerBiOauth.controller.js';
import { Dynamics365OauthController } from './controllers/dynamics365Oauth.controller.js';
import { XeroOauthController } from './controllers/xeroOauth.controller.js';
import { QuickbooksOauthController } from './controllers/quickbooksOauth.controller.js';
import { ZoomOauthController } from './controllers/zoomOauth.controller.js';
import { LinkedinOauthController } from './controllers/linkedinOauth.controller.js';
import { CredentialSchemaController } from './controllers/credentialSchema.controller.js';
import { CredentialTestController } from './controllers/credentialTest.controller.js';
import { ConnectorCatalogService } from './services/connectorCatalog.service.js';
import { ConnectorInstanceService } from './services/connectorInstance.service.js';
import { CredentialSsrfGuardService } from './services/credentialSsrfGuard.service.js';
import { CredentialValidationService } from './services/credentialValidation.service.js';
import { ConnectorInstanceInternalService } from './internal/connectorInstanceInternal.service.js';
import { SignInRenewalSchedule } from './internal/credentials/signInRenewal.schedule.js';
import { RotatedSecretStore } from './internal/credentials/rotatedSecret.store.js';
import { ConnectorRefreshLeaseService } from './internal/credentials/refreshLease.service.js';
import { ConnectorSeedService } from './services/connectorSeed.service.js';
import { SlackOauthService } from './services/slackOauth.service.js';
import { GoogleOauthService } from './services/googleOauth.service.js';
import { ZendeskOauthService } from './services/zendeskOauth.service.js';
import { AirtableOauthService } from './services/airtableOauth.service.js';
import { NotionOauthService } from './services/notionOauth.service.js';
import { IntercomOauthService } from './services/intercomOauth.service.js';
import { ShopifyOauthService } from './services/shopifyOauth.service.js';
import { MicrosoftOauthService } from './services/microsoftOauth.service.js';
import { PowerBiOauthService } from './services/powerBiOauth.service.js';
import { Dynamics365OauthService } from './services/dynamics365Oauth.service.js';
import { JiraOauthService } from './services/jiraOauth.service.js';
import { XeroOauthService } from './services/xeroOauth.service.js';
import { QuickbooksOauthService } from './services/quickbooksOauth.service.js';
import { OutreachOauthService } from './services/outreachOauth.service.js';
import { LinearOauthService } from './services/linearOauth.service.js';
import { ZoomOauthService } from './services/zoomOauth.service.js';
import { LinkedinOauthService } from './services/linkedinOauth.service.js';
import { ConnectorRegistryService } from './services/connectorRegistry.service.js';
import { ProbeClientService } from './services/probeClient.service.js';
import { MarketoTokenService } from './services/marketoToken.service.js';
import { PaypalTokenService } from './services/paypalToken.service.js';
import { SfmcTokenService } from './services/sfmcToken.service.js';
import { SalesforceTokenService } from './services/salesforceToken.service.js';
import { PaylocityTokenService } from './services/paylocityToken.service.js';
import { CventTokenService } from './services/cventToken.service.js';
import { CoupaTokenService } from './services/coupaToken.service.js';
import { DomoTokenService } from './services/domoToken.service.js';
import { SugarcrmTokenService } from './services/sugarcrmToken.service.js';
import { ZoominfoTokenService } from './services/zoominfoToken.service.js';
import { AnaplanTokenService } from './services/anaplanToken.service.js';
import { OneloginTokenService } from './services/oneloginToken.service.js';
import { MicrosoftTokenService } from './services/microsoftToken.service.js';
import { GenericHttpTokenService } from './services/genericHttpToken.service.js';
import { GoogleTokenService } from './services/googleToken.service.js';
import { JiraTokenService } from './services/jiraToken.service.js';
import { QuickbooksTokenService } from './services/quickbooksToken.service.js';
import { ZoomTokenService } from './services/zoomToken.service.js';
import { XeroTokenService } from './services/xeroToken.service.js';
import { PinterestOauthController } from './controllers/pinterestOauth.controller.js';
import { PinterestOauthService } from './services/pinterestOauth.service.js';
import { RingcentralOauthController } from './controllers/ringcentralOauth.controller.js';
import { RingcentralOauthService } from './services/ringcentralOauth.service.js';
import { AdrollOauthController } from './controllers/adrollOauth.controller.js';
import { GustoOauthController } from './controllers/gustoOauth.controller.js';
import { SquareOauthController } from './controllers/squareOauth.controller.js';
import { MondayOauthController } from './controllers/mondayOauth.controller.js';
import { DocusignOauthController } from './controllers/docusignOauth.controller.js';
import { AdrollOauthService } from './services/adrollOauth.service.js';
import { GustoOauthService } from './services/gustoOauth.service.js';
import { GustoTokenService } from './services/gustoToken.service.js';
import { SquareOauthService } from './services/squareOauth.service.js';
import { SquareTokenService } from './services/squareToken.service.js';
import { OauthRefreshTokenService } from './services/oauthRefreshToken.service.js';
import { MondayOauthService } from './services/mondayOauth.service.js';
import { DocusignOauthService } from './services/docusignOauth.service.js';
import { MondayTokenService } from './services/mondayToken.service.js';
import { AdpProxyService } from './internal/adpProxy.service.js';
import { ZohoTokenService } from './services/zohoToken.service.js';
import { YotpoTokenService } from './services/yotpoToken.service.js';
import { ShopwareTokenService } from './services/shopwareToken.service.js';
import { ClientCredentialsTokenService } from './services/clientCredentialsToken.service.js';

// FlowRun (read arm only is used) — the internal credential-resolution endpoint
// derives the caller's org from the run named in X-KF-Run-Id (G2 IDOR fix).
const ENTITIES = [Connector, ConnectorInstance, ConnectorInstanceUsage, FlowRun, FlowVersion, SecretRef];

@Module({
  imports: [AuthModule, DependencyGraphModule, SecretRefsModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [
    ConnectorCatalogController,
    ConnectorInstanceController,
    ConnectorInstanceInternalController,
    SlackOauthController,
    GoogleOauthController,
    ZendeskOauthController,
    AirtableOauthController,
    NotionOauthController,
    IntercomOauthController,
    ShopifyOauthController,
    MicrosoftOauthController,
    PowerBiOauthController,
    Dynamics365OauthController,
    JiraOauthController,
    LinearOauthController,
    OutreachOauthController,
    XeroOauthController,
    QuickbooksOauthController,
    ZoomOauthController,
    LinkedinOauthController,
    PinterestOauthController,
    RingcentralOauthController,
    AdrollOauthController,
    GustoOauthController,
    SquareOauthController,
    MondayOauthController,
    DocusignOauthController,
    CredentialSchemaController,
    CredentialTestController,
  ],
  providers: [
    ConnectorCatalogService,
    ConnectorInstanceService,
    CredentialSsrfGuardService,
    CredentialValidationService,
    ConnectorSeedService,
    // Single-flight lease serialising credential materialisation per connector
    // instance, so concurrent resolves cannot double-spend a single-use OAuth
    // refresh token. Vendor-agnostic: no materialiser references it.
    ConnectorRefreshLeaseService,
    RotatedSecretStore,
    SignInRenewalSchedule,
    ConnectorInstanceInternalService,
    AdpProxyService,
    SlackOauthService,
    GoogleOauthService,
    ZendeskOauthService,
    AirtableOauthService,
    NotionOauthService,
    IntercomOauthService,
    ShopifyOauthService,
    MicrosoftOauthService,
    PowerBiOauthService,
    Dynamics365OauthService,
    JiraOauthService,
    LinearOauthService,
    OutreachOauthService,
    XeroOauthService,
    QuickbooksOauthService,
    ZoomOauthService,
    LinkedinOauthService,
    ConnectorRegistryService,
    ProbeClientService,
    MarketoTokenService,
    PaypalTokenService,
    SfmcTokenService,
    SalesforceTokenService,
    PaylocityTokenService,
    CventTokenService,
    CoupaTokenService,
    DomoTokenService,
    SugarcrmTokenService,
    ZoominfoTokenService,
    AnaplanTokenService,
    PinterestOauthService,
    RingcentralOauthService,
    AdrollOauthService,
    GustoOauthService,
    GustoTokenService,
    SquareOauthService,
    SquareTokenService,
    OauthRefreshTokenService,
    MondayOauthService,
    DocusignOauthService,
    MondayTokenService,
    OneloginTokenService,
    MicrosoftTokenService,
    GenericHttpTokenService,
    GoogleTokenService,
    JiraTokenService,
    QuickbooksTokenService,
    ZoomTokenService,
    XeroTokenService,
    ZohoTokenService,
    YotpoTokenService,
    ShopwareTokenService,
    ClientCredentialsTokenService,
    KFEventEmitterV2,
    // SECURITY (audit 2026-05-21 svc-Vuln-4): SlackOauthService and
    // GoogleOauthService claim OAuth state nonces here to enforce single-use
    // semantics. Same per-module Redis-factory pattern triggers.module.ts uses.
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('ConnectorsModule IB_REDIS_CLIENT', defaultRedisUrl(), {
          maxRetriesPerRequest: null,
          // Command-only client: see the rule in redisClientFactory.ts.
          commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
        }),
    },
  ],
  exports: [
    ConnectorCatalogService,
    ConnectorInstanceService,
    ConnectorInstanceInternalService,
    SlackOauthService,
    GoogleOauthService,
    ZendeskOauthService,
    AirtableOauthService,
    NotionOauthService,
    IntercomOauthService,
    ShopifyOauthService,
    MicrosoftOauthService,
    PowerBiOauthService,
    Dynamics365OauthService,
    JiraOauthService,
    LinearOauthService,
    XeroOauthService,
    QuickbooksOauthService,
    ZoomOauthService,
    LinkedinOauthService,
    PinterestOauthService,
    RingcentralOauthService,
    AdrollOauthService,
    GustoOauthService,
    GustoTokenService,
    SquareOauthService,
    SquareTokenService,
    OauthRefreshTokenService,
    MondayOauthService,
    DocusignOauthService,
    MondayTokenService,
    OneloginTokenService,
    ConnectorRegistryService,
    ProbeClientService,
    MarketoTokenService,
    PaypalTokenService,
    SfmcTokenService,
    SalesforceTokenService,
    PaylocityTokenService,
    CventTokenService,
    CoupaTokenService,
    DomoTokenService,
    SugarcrmTokenService,
    ZoominfoTokenService,
    AnaplanTokenService,
    MicrosoftTokenService,
    GenericHttpTokenService,
    GoogleTokenService,
    JiraTokenService,
    QuickbooksTokenService,
    ZoomTokenService,
    XeroTokenService,
    ZohoTokenService,
    YotpoTokenService,
    ShopwareTokenService,
    ClientCredentialsTokenService,
  ],
})
export class ConnectorsModule {}
