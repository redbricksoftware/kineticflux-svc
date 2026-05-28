import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { Connector, ConnectorInstance, ConnectorInstanceUsage, FlowVersion, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { DependencyGraphModule } from '../dependency-graph/dependencyGraph.module';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service';
import { IB_REDIS_CLIENT } from '../runEvents/services/runEvents.service';
import { ConnectorCatalogController } from './controllers/connectorCatalog.controller';
import { ConnectorInstanceController } from './controllers/connectorInstance.controller';
import { ConnectorInstanceInternalController } from './internal/connectorInstanceInternal.controller';
import { SlackOauthController } from './controllers/slackOauth.controller';
import { GoogleOauthController } from './controllers/googleOauth.controller';
import { ZendeskOauthController } from './controllers/zendeskOauth.controller';
import { AirtableOauthController } from './controllers/airtableOauth.controller';
import { NotionOauthController } from './controllers/notionOauth.controller';
import { IntercomOauthController } from './controllers/intercomOauth.controller';
import { ShopifyOauthController } from './controllers/shopifyOauth.controller';
import { JiraOauthController } from './controllers/jiraOauth.controller';
import { LinearOauthController } from './controllers/linearOauth.controller';
import { MicrosoftOauthController } from './m365/microsoft-oauth.controller';
import { PowerBiOauthController } from './controllers/powerBiOauth.controller';
import { Dynamics365OauthController } from './controllers/dynamics365Oauth.controller';
import { XeroOauthController } from './controllers/xeroOauth.controller';
import { QuickbooksOauthController } from './controllers/quickbooksOauth.controller';
import { ZoomOauthController } from './controllers/zoomOauth.controller';
import { LinkedinOauthController } from './controllers/linkedinOauth.controller';
import { CredentialSchemaController } from './controllers/credentialSchema.controller';
import { CredentialTestController } from './controllers/credentialTest.controller';
import { ConnectorCatalogService } from './services/connectorCatalog.service';
import { ConnectorInstanceService } from './services/connectorInstance.service';
import { ConnectorInstanceInternalService } from './internal/connectorInstanceInternal.service';
import { ConnectorSeedService } from './services/connectorSeed.service';
import { SlackOauthService } from './services/slackOauth.service';
import { GoogleOauthService } from './services/googleOauth.service';
import { ZendeskOauthService } from './services/zendeskOauth.service';
import { AirtableOauthService } from './services/airtableOauth.service';
import { NotionOauthService } from './services/notionOauth.service';
import { IntercomOauthService } from './services/intercomOauth.service';
import { ShopifyOauthService } from './services/shopifyOauth.service';
import { MicrosoftOauthService } from './services/microsoftOauth.service';
import { PowerBiOauthService } from './services/powerBiOauth.service';
import { Dynamics365OauthService } from './services/dynamics365Oauth.service';
import { JiraOauthService } from './services/jiraOauth.service';
import { XeroOauthService } from './services/xeroOauth.service';
import { QuickbooksOauthService } from './services/quickbooksOauth.service';
import { LinearOauthService } from './services/linearOauth.service';
import { ZoomOauthService } from './services/zoomOauth.service';
import { LinkedinOauthService } from './services/linkedinOauth.service';
import { ConnectorRegistryService } from './services/connectorRegistry.service';
import { MarketoTokenService } from './services/marketoToken.service';
import { PaypalTokenService } from './services/paypalToken.service';
import { SfmcTokenService } from './services/sfmcToken.service';
import { PaylocityTokenService } from './services/paylocityToken.service';
import { CventTokenService } from './services/cventToken.service';
import { CoupaTokenService } from './services/coupaToken.service';
import { PinterestOauthController } from './controllers/pinterestOauth.controller';
import { PinterestOauthService } from './services/pinterestOauth.service';
import { RingcentralOauthController } from './controllers/ringcentralOauth.controller';
import { RingcentralOauthService } from './services/ringcentralOauth.service';

const ENTITIES = [Connector, ConnectorInstance, ConnectorInstanceUsage, FlowVersion, SecretRef];

@Module({
  imports: [AuthModule, DependencyGraphModule, SecretRefsModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [ConnectorCatalogController, ConnectorInstanceController, ConnectorInstanceInternalController, SlackOauthController, GoogleOauthController, ZendeskOauthController, AirtableOauthController, NotionOauthController, IntercomOauthController, ShopifyOauthController, MicrosoftOauthController, PowerBiOauthController, Dynamics365OauthController, JiraOauthController, LinearOauthController, XeroOauthController, QuickbooksOauthController, ZoomOauthController, LinkedinOauthController, PinterestOauthController, RingcentralOauthController, CredentialSchemaController, CredentialTestController],
  providers: [
    ConnectorCatalogService,
    ConnectorInstanceService,
    ConnectorSeedService,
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
    ConnectorRegistryService,
    MarketoTokenService,
    PaypalTokenService,
    SfmcTokenService,
    PaylocityTokenService,
    CventTokenService,
    CoupaTokenService,
    PinterestOauthService,
    RingcentralOauthService,
    KFEventEmitterV2,
    // SECURITY (audit 2026-05-21 svc-Vuln-4): SlackOauthService and
    // GoogleOauthService claim OAuth state nonces here to enforce single-use
    // semantics. Same per-module Redis-factory pattern triggers.module.ts uses.
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
        }),
    },
  ],
  exports: [ConnectorCatalogService, ConnectorInstanceService, ConnectorInstanceInternalService, SlackOauthService, GoogleOauthService, ZendeskOauthService, AirtableOauthService, NotionOauthService, IntercomOauthService, ShopifyOauthService, MicrosoftOauthService, PowerBiOauthService, Dynamics365OauthService, JiraOauthService, LinearOauthService, XeroOauthService, QuickbooksOauthService, ZoomOauthService, LinkedinOauthService, PinterestOauthService, RingcentralOauthService, ConnectorRegistryService, MarketoTokenService, PaypalTokenService, SfmcTokenService, PaylocityTokenService, CventTokenService, CoupaTokenService],
})
export class ConnectorsModule {}
