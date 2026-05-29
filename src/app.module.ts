import { Module } from '@nestjs/common';
import { KFLoggerModule } from '@kineticflux/logger';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { BullModule } from '@nestjs/bullmq';
import {
  Agent,
  Alert,
  AssistOrgConfig,
  AssistPlatformConfig,
  Category,
  ComponentIntegrationMinutes,
  Connector,
  ConnectorInstance,
  ConnectorInstanceUsage,
  Flow,
  FlowRun,
  FlowRunVertexResult,
  FlowSecretBinding,
  FlowVersion,
  ImpersonationElevation,
  ImpersonationSession,
  Organization,
  OrganizationVault,
  OrgProServiceConfig,
  OrgVaultRecoveryShare,
  Permission,
  PlatformAuditLog,
  PlatformEventLog,
  ProServiceQuote,
  ProServiceQuoteSettings,
  RefreshTokenSession,
  Role,
  RoleMembership,
  RolePermission,
  SecretAccessLog,
  SecretRef,
  Template,
  PlatformSetting,
  Trigger,
  TriggerPollCursor,
  User,
  WebhookDelivery,
} from '@kineticflux/shared-dto';

import { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { Runner } from '@kineticflux/shared-dto/runners/runner.entity';
import { PlatformHealthTransition } from '@kineticflux/shared-dto/platform/platformHealthTransition.entity';
import { FlowDependencyEdge } from '@kineticflux/shared-dto/dependency-graph/flowDependencyEdge.entity';
import { ComponentAIMetadata } from './component-ai-metadata/entities/component-ai-metadata.entity';
import { AssistConversation } from './assist/entities/assist-conversation.entity';
import { AssistMessage } from './assist/entities/assist-message.entity';
import { TokenWebhookConfig } from './token-svc/entities/token-webhook-config.entity';
import { AgentsModule } from './agents/agents.module';
import { AlertsModule } from './alerts/alerts.module';

import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AssistConfigModule } from './assist-config/assist-config.module';
import { AssistModule } from './assist/assist.module';
import { McpModule } from './mcp/mcp.module';
import { AuthModule } from './auth/auth.module';
import { ConnectorsModule } from './connectors/connectors.module';
import { CategoriesModule } from './categories/categories.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { ComponentAIMetadataModule } from './component-ai-metadata/component-ai-metadata.module';
import { ComponentAssistModule } from './component-assist/component-assist.module';
import { CostModule } from './cost/cost.module';
import { ComponentsModule } from './components/components.module';
import { FlowRunVertexResultsModule } from './flowRunVertexResults/flowRunVertexResults.module';
import { FlowsModule } from './flows/flows.module';
import { OrganizationModule } from './organization/organization.module';
import { RunEventsModule } from './runEvents/runEvents.module';
import { RunsModule } from './runs/runs.module';
import { SecretRefsModule } from './secretRefs/secretRefs.module';
import { TemplatesModule } from './templates/templates.module';
import { TokenSvcModule } from './token-svc/token-svc.module';
import { EvalSvcModule } from './eval-svc/eval-svc.module';
import { TriggersModule } from './triggers/triggers.module';
import { ArtifactsModule } from './artifacts/artifacts.module';
import { OrgVaultModule } from './orgVault/orgVault.module';
import { KDerivedCacheModule } from './orgVault/kDerivedCache.module';
import { ProServiceQuoteModule } from './pro-service-quote/pro-service-quote.module';
import { ComponentDriftModule } from './component-drift/component-drift.module';
import { DependencyGraphModule } from './dependency-graph/dependencyGraph.module';
import { PlatformModule } from './platform/platform.module';
import { PlatformHealthModule } from './platform/health/platformHealth.module';
import { PlatformQueueHealthModule } from './platform/queue-health/platformQueueHealth.module';
import { PlatformWebhookDeliverabilityModule } from './platform/webhook-deliverability/platformWebhookDeliverability.module';
import { PlatformConnectorVendorHealthModule } from './platform/connector-vendor-health/platformConnectorVendorHealth.module';
import { PlatformCostUsageRollupModule } from './platform/cost-usage-rollup/platformCostUsageRollup.module';
import { WebhookOutboundModule } from './webhookOutbound/webhookOutbound.module';
import { PayloadOffloadModule } from './payloadOffload/payloadOffload.module';
import { ZendeskModule } from './connectors/zendesk/zendesk.module';
import { GitHubModule } from './connectors/github/github.module';
import { SqsModule } from './connectors/sqs/sqs.module';
import { KafkaModule } from './connectors/kafka/kafka.module';
import { PubSubModule } from './connectors/pubsub/pubsub.module';
import { PlatformSettingsModule } from './platform-settings/platform-settings.module';

export const ENTITIES = [
  Agent,
  Alert,
  AssistConversation,
  AssistMessage,
  AssistOrgConfig,
  AssistPlatformConfig,
  Category,
  ComponentAIMetadata,
  ComponentIntegrationMinutes,
  Connector,
  ConnectorInstance,
  ConnectorInstanceUsage,
  Flow,
  FlowDependencyEdge,
  FlowRun,
  FlowRunVertexResult,
  FlowSecretBinding,
  FlowVersion,
  ImpersonationElevation,
  ImpersonationSession,
  Organization,
  OrganizationVault,
  OrgProServiceConfig,
  OrgVaultRecoveryShare,
  Permission,
  PlatformAuditLog,
  PlatformEventLog,
  ProServiceQuote,
  ProServiceQuoteSettings,
  RefreshTokenSession,
  Role,
  RoleMembership,
  RolePermission,
  SecretAccessLog,
  SecretRef,
  Template,
  TokenWebhookConfig,
  Trigger,
  TriggerPollCursor,
  User,
  WebhookDelivery,
  RunArtifact,
  Runner,
  PlatformHealthTransition,
  PlatformSetting,
];

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    KFLoggerModule.forRoot({ service: 'svc' }),
    EventEmitterModule.forRoot({
      // wildcard enables '**' subscriptions (used by platform_event_logs listener).
      // Per-segment delimiter is the default '.'; existing dotted @OnEvent listeners
      // (e.g. 'flow.created') continue to match exactly — only the emitter side
      // would need to use array-form ['flow','created'] to trigger wildcard routing,
      // and no emitter in this codebase does that.
      wildcard: true,
    }),
    // SECURITY (audit C2): default rate-limit applied to ALL routes. The
    // global limit is generous (300 req / minute / IP). Auth routes carry
    // a tighter per-route override via @Throttle({ default: ... }).
    // skipIf: under NODE_ENV=test (Playwright live suite, Jest e2e) the
    // per-test login fixture would otherwise blow through the 10/min auth
    // budget on its own. Production paths never set NODE_ENV=test.
    ThrottlerModule.forRoot({
      throttlers: [{ ttl: 60_000, limit: 300 }],
      skipIf: () => process.env.NODE_ENV === 'test',
    }),
    TypeOrmModule.forRoot({
      type: 'postgres',
      host: process.env.DB_HOST ?? 'localhost',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'postgres',
      password: process.env.DB_PASSWORD ?? 'postgres',
      database: process.env.DB_NAME ?? 'kineticflux',
      entities: ENTITIES,
      // Migrations are the single source of truth for schema in every
      // environment (local, test, staging, prod). We never use TypeORM
      // `synchronize` — it silently mutates schema from entities and masks
      // missing migrations (e.g. enum values added by synchronize but never
      // captured in a migration; see migrations/1700000000000-InitialSchema.ts).
      synchronize: false,
      migrationsRun: true,
      migrations: [`${__dirname}/migrations/*{.ts,.js}`],
      // 'each' wraps every migration in its own transaction unless the migration
      // explicitly sets `transaction = false` (e.g. ALTER TYPE … ADD VALUE which
      // must commit before subsequent statements can reference the new enum value).
      // TypeORM's default 'all' mode rejects any migration that overrides this,
      // so we switch to 'each' to allow per-migration overrides.
      migrationsTransactionMode: 'each',
      logging: false,
      extra: {
        min: 1,
        max: 5,
      },
    }),
    TypeOrmModule.forRoot({
      name: 'read',
      type: 'postgres',
      host: process.env.DB_READ_HOST ?? 'localhost',
      port: Number(process.env.DB_READ_PORT ?? 5432),
      username: process.env.DB_READ_USER ?? 'postgres',
      password: process.env.DB_READ_PASSWORD ?? 'postgres',
      database: process.env.DB_READ_NAME ?? 'kineticflux',
      entities: ENTITIES,
      synchronize: false,
      logging: false,
      extra: {
        min: 1,
        max: 5,
      },
    }),
    BullModule.forRootAsync({
      useFactory: () => ({
        connection: {
          // BullMQ takes a single URL via the `url` shorthand; ioredis interprets it.
          url: process.env.REDIS_URL ?? 'redis://localhost:6379',
          // BullMQ requires this when sharing a connection across producers.
          maxRetriesPerRequest: null,
        },
      }),
    }),
    BullModule.registerQueue({ name: 'runs-default' }, { name: 'runs-high' }, { name: 'runs-low' }, { name: 'usage-retry' }),
    AgentsModule,
    AlertsModule,
    AssistConfigModule,
    AssistModule,
    McpModule,
    AuthModule,
    ConnectorsModule,
    CategoriesModule,
    ComponentAIMetadataModule,
    CostModule,
    ComponentAssistModule,
    ComponentsModule,
    DashboardModule,
    DependencyGraphModule,
    FlowRunVertexResultsModule,
    FlowsModule,
    OrganizationModule,
    RunEventsModule,
    RunsModule,
    SecretRefsModule,
    TemplatesModule,
    TokenSvcModule,
    EvalSvcModule,
    TriggersModule,
    ArtifactsModule,
    KDerivedCacheModule,
    OrgVaultModule,
    ProServiceQuoteModule,
    ComponentDriftModule,
    PlatformModule,
    PlatformHealthModule,
    PlatformQueueHealthModule,
    PlatformWebhookDeliverabilityModule,
    PlatformConnectorVendorHealthModule,
    PlatformCostUsageRollupModule,
    PayloadOffloadModule,
    WebhookOutboundModule,
    ZendeskModule,
    GitHubModule,
    SqsModule,
    KafkaModule,
    PubSubModule,
    PlatformSettingsModule,
  ],
  controllers: [AppController],
  providers: [AppService, { provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
