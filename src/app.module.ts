import { ClassSerializerInterceptor, Module } from '@nestjs/common';
import { KFLoggerModule } from '@kineticflux/logger';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ThrottlerModule } from '@nestjs/throttler';
import { RateLimitGuard } from './shared/guards/rateLimit.guard.js';
import { BullModule } from '@nestjs/bullmq';
import { bullmqQueueShutdownGuardProvider } from './shared/bullmqShutdownGuard.js';
import { AccessTokenGuard } from './auth/guards/accessToken.guard.js';
import { PermissionsRESTGuard } from './auth/guards/permissionsREST.guard.js';
import { PasswordChangeRequiredGuard } from './auth/guards/passwordChangeRequired.guard.js';
import { ENTITIES } from './entities.js';
import { MIGRATIONS } from './migrations/index.js';
import { AgentsModule } from './agents/agents.module.js';
import { ConsentModule } from './consent/consent.module.js';
import { ConversationModule } from './conversations/conversations.module.js';
import { AlertsModule } from './alerts/alerts.module.js';
import { BillingModule } from './billing/billing.module.js';

import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AssistConfigModule } from './assist-config/assist-config.module.js';
import { AssistModule } from './assist/assist.module.js';
import { McpModule } from './mcp/mcp.module.js';
import { McpServersModule } from './mcp-servers/mcp-servers.module.js';
import { OauthModule } from './oauth/oauth.module.js';
import { AuthModule } from './auth/auth.module.js';
import { ConnectorAppsModule } from './connector-apps/connector-apps.module.js';
import { ConnectorsModule } from './connectors/connectors.module.js';
import { CategoriesModule } from './categories/categories.module.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { ComponentAIMetadataModule } from './component-ai-metadata/component-ai-metadata.module.js';
import { ComponentAssistModule } from './component-assist/component-assist.module.js';
import { CostModule } from './cost/cost.module.js';
import { ComponentsModule } from './components/components.module.js';
import { FlowDiagnosisModule } from './flow-diagnosis/flow-diagnosis.module.js';
import { FlowRunVertexResultsModule } from './flowRunVertexResults/flowRunVertexResults.module.js';
import { FlowsModule } from './flows/flows.module.js';
import { FlowTodosModule } from './flow-todos/flow-todos.module.js';
import { OrganizationModule } from './organization/organization.module.js';
import { NotificationsCenterModule } from './notifications-center/notifications-center.module.js';
import { RunEventsModule } from './runEvents/runEvents.module.js';
import { RunsModule } from './runs/runs.module.js';
import { SecretRefsModule } from './secretRefs/secretRefs.module.js';
import { TemplatesModule } from './templates/templates.module.js';
import { TokenSvcModule } from './token-svc/token-svc.module.js';
import { EvalSvcModule } from './eval-svc/eval-svc.module.js';
import { TriggersModule } from './triggers/triggers.module.js';
import { ArtifactsModule } from './artifacts/artifacts.module.js';
import { OrgVaultModule } from './orgVault/orgVault.module.js';
import { KDerivedCacheModule } from './orgVault/kDerivedCache.module.js';
import { ProServiceQuoteModule } from './pro-service-quote/pro-service-quote.module.js';
import { ComponentDriftModule } from './component-drift/component-drift.module.js';
import { DependencyGraphModule } from './dependency-graph/dependencyGraph.module.js';
import { PlatformModule } from './platform/platform.module.js';
import { PlatformHealthModule } from './platform/health/platformHealth.module.js';
import { PlatformQueueHealthModule } from './platform/queue-health/platformQueueHealth.module.js';
import { PlatformWebhookDeliverabilityModule } from './platform/webhook-deliverability/platformWebhookDeliverability.module.js';
import { PlatformConnectorVendorHealthModule } from './platform/connector-vendor-health/platformConnectorVendorHealth.module.js';
import { PlatformCostUsageRollupModule } from './platform/cost-usage-rollup/platformCostUsageRollup.module.js';
import { WebhookOutboundModule } from './webhookOutbound/webhookOutbound.module.js';
import { PayloadOffloadModule } from './payloadOffload/payloadOffload.module.js';
import { ZendeskModule } from './connectors/zendesk/zendesk.module.js';
import { GitHubModule } from './connectors/github/github.module.js';
import { SlackWebhookModule } from './connectors/slack/slack.module.js';
import { SqsModule } from './connectors/sqs/sqs.module.js';
import { KafkaModule } from './connectors/kafka/kafka.module.js';
import { PubSubModule } from './connectors/pubsub/pubsub.module.js';
import { PlatformSettingsModule } from './platform-settings/platform-settings.module.js';
import { RateLimitsModule } from './rateLimits/rateLimits.module.js';
import { TiersModule } from './tiers/tiers.module.js';
import { SharedModule } from './shared/shared.module.js';
import { ThrottlerRedisStorage } from './shared/throttlerRedisStorage.js';
import { DEFAULT_POOL_CONNECTION_TIMEOUT_MS, pgSessionExtra, poolConnectionTimeoutMs, poolMax, poolMin } from './shared/config/dbPoolConfig.js';
import { pgPoolGuards } from './shared/config/pgQueryDeadline.js';
import { buildPgConnection } from './shared/config/dbConnection.js';

// Re-export ENTITIES so existing code that imports from app.module.ts continues to work.
export { ENTITIES } from './entities.js';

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
    // The ONLY forRoot() of ScheduleModule in the app. It is global and finds the
    // @Cron/@Interval handlers of every module by itself; a second call registers
    // all of them once more, so each job would run twice per tick.
    ScheduleModule.forRoot(),
    SharedModule,
    // SECURITY (audit C2 + W10): default rate-limit applied to ALL routes. The
    // global limit is generous (300 req / minute / IP). Auth routes carry
    // a tighter per-route override via @Throttle({ default: ... }).
    // skipIf: under NODE_ENV=test (Playwright live suite, Jest e2e) the
    // per-test login fixture would otherwise blow through the 10/min auth
    // budget on its own. Production paths never set NODE_ENV=test.
    //
    // W10: storage is the Redis-backed ThrottlerRedisStorage (from SharedModule)
    // so counters are CLUSTER-GLOBAL. With the default in-memory store the
    // per-route auth limits were per-pod, so an attacker could rotate which pod
    // served the request to multiply the budget by the replica count.
    ThrottlerModule.forRootAsync({
      imports: [SharedModule],
      inject: [ThrottlerRedisStorage],
      useFactory: (storage: ThrottlerRedisStorage) => ({
        throttlers: [{ ttl: 60_000, limit: 300 }],
        storage,
        skipIf: () => process.env.NODE_ENV === 'test',
      }),
    }),
    TypeOrmModule.forRoot({
      type: 'postgres',
      ...buildPgConnection('primary'),
      entities: ENTITIES,
      // Migrations are the single source of truth for schema in every
      // environment (local, test, staging, prod). We never use TypeORM
      // `synchronize` — it silently mutates schema from entities and masks
      // missing migrations (e.g. enum values added by synchronize but never
      // captured in a migration; see migrations/1700000000000-InitialSchema.ts).
      synchronize: false,
      migrationsRun: true,
      migrations: MIGRATIONS,
      // 'each' wraps every migration in its own transaction unless the migration
      // explicitly sets `transaction = false` (e.g. ALTER TYPE … ADD VALUE which
      // must commit before subsequent statements can reference the new enum value).
      // TypeORM's default 'all' mode rejects any migration that overrides this,
      // so we switch to 'each' to allow per-migration overrides.
      //
      // RES-SVC-8 NOTE FOR MIGRATION AUTHORS: migrations run on this pool, so
      // they inherit its default `statement_timeout` (30s). A migration whose
      // single statement can legitimately exceed that — a backfill, an index
      // build over a large table — must lift the bound itself as its FIRST
      // statement: `SELECT set_config('statement_timeout', '0', true)` inside
      // the transaction, or a plain `SET statement_timeout = 0` when the
      // migration sets `transaction = false`.
      migrationsTransactionMode: 'each',
      logging: false,
      // Writer pool: API writes + event-consumer writeback. Override with
      // DB_POOL_MIN / DB_POOL_MAX.
      extra: {
        min: poolMin(process.env.DB_POOL_MIN, 2),
        max: poolMax(process.env.DB_POOL_MAX, 10),
        connectionTimeoutMillis: poolConnectionTimeoutMs(process.env.DB_POOL_CONNECTION_TIMEOUT_MS, DEFAULT_POOL_CONNECTION_TIMEOUT_MS),
        // RES-SVC-8: default server-side statement_timeout. Transaction-scoped
        // overrides (SET LOCAL) still win locally.
        ...pgSessionExtra(process.env.DB_STATEMENT_TIMEOUT_MS),
        // Client-side bound for connections that stop answering.
        ...pgPoolGuards(process.env.DB_STATEMENT_TIMEOUT_MS, process.env.DB_QUERY_DEADLINE_MS),
      },
    }),
    TypeOrmModule.forRoot({
      name: 'read',
      type: 'postgres',
      // Each DB_READ_* falls back to the corresponding writer var, then the
      // dev default. This means a single-DB deployment (no DB_READ_* set) sends
      // read-replica queries to the REAL writer host rather than 'localhost',
      // so @InjectRepository(Entity,'read') works correctly without requiring
      // a dedicated replica. A configured replica still wins when DB_READ_*
      // is set. In production, a PARTIAL DB_READ_* config (some vars set, some
      // not) is rejected by assertDbProductionConfig() at boot.
      ...buildPgConnection('read'),
      entities: ENTITIES,
      synchronize: false,
      logging: false,
      // Read-replica pool: read-heavy list/platform endpoints. Override with
      // DB_READ_POOL_MIN / DB_READ_POOL_MAX (falls back to the writer knobs,
      // then the default) so a single-DB deployment can tune one pair.
      extra: {
        min: poolMin(process.env.DB_READ_POOL_MIN ?? process.env.DB_POOL_MIN, 2),
        max: poolMax(process.env.DB_READ_POOL_MAX ?? process.env.DB_POOL_MAX, 10),
        connectionTimeoutMillis: poolConnectionTimeoutMs(process.env.DB_READ_POOL_CONNECTION_TIMEOUT_MS ?? process.env.DB_POOL_CONNECTION_TIMEOUT_MS, DEFAULT_POOL_CONNECTION_TIMEOUT_MS),
        ...pgSessionExtra(process.env.DB_STATEMENT_TIMEOUT_MS),
        // Client-side bound for connections that stop answering.
        ...pgPoolGuards(process.env.DB_STATEMENT_TIMEOUT_MS, process.env.DB_QUERY_DEADLINE_MS),
      },
    }),
    // Health-probe pools (svc-qa-p2, follow-up to BUG-QA-5 / SVC-PERF-056):
    // PostgresPrimaryProbe/PostgresReplicaProbe run a bounded `SELECT 1` every
    // 10s (healthPoller.service.ts). The query_timeout fix stops a probe from
    // leaking a checked-out connection forever, but as long as it shares the
    // writer/read pools above it still competes with real API/write traffic
    // for one of the `max: 10` slots — exactly when DB slowness makes that
    // slot most valuable. These two connections exist ONLY to isolate that
    // competition: a dedicated 1-connection pool per target means probe
    // pressure can NEVER take a slot away from the app pools, at the cost of
    // one extra idle-capable connection per svc replica. Same target
    // host/db/credentials as the pools above (DB_HOST / DB_READ_HOST) — this
    // is a second physical connection to the same Postgres, not a new
    // dependency. No entities: these DataSources are never used for
    // repositories, only for the probes' raw `pool.query('SELECT 1')` via
    // getMasterPool (pgProbeQueryTimeout.ts).
    //
    // Deliberately NOT given the app pools' `statement_timeout` (RES-SVC-8):
    // the probes are bounded by pg's CLIENT-side `query_timeout`, which is the
    // only bound that works against the blackhole failure they exist to detect
    // (see pgProbeQueryTimeout.ts — a packet the server never receives never
    // starts a server-side clock).
    TypeOrmModule.forRoot({
      name: 'health-primary',
      type: 'postgres',
      ...buildPgConnection('primary'),
      entities: [],
      synchronize: false,
      logging: false,
      extra: {
        min: 0,
        max: 1,
        // Stays open while idle: when all connections of Postgres are taken it could not
        // reopen, and the server would report itself unready while it still works (svc-914-04).
        idleTimeoutMillis: 0,
        connectionTimeoutMillis: poolConnectionTimeoutMs(process.env.DB_POOL_CONNECTION_TIMEOUT_MS, DEFAULT_POOL_CONNECTION_TIMEOUT_MS),
      },
    }),
    TypeOrmModule.forRoot({
      name: 'health-replica',
      type: 'postgres',
      ...buildPgConnection('read'),
      entities: [],
      synchronize: false,
      logging: false,
      extra: {
        min: 0,
        max: 1,
        connectionTimeoutMillis: poolConnectionTimeoutMs(process.env.DB_READ_POOL_CONNECTION_TIMEOUT_MS ?? process.env.DB_POOL_CONNECTION_TIMEOUT_MS, DEFAULT_POOL_CONNECTION_TIMEOUT_MS),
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
        // Test-only BullMQ key namespace (TRTO Task C). Absent in dev/prod, so
        // the `prefix` key is omitted entirely and BullMQ falls back to its
        // default `bull` — runtime behavior is byte-identical. The parallel-e2e
        // harness (test/setup-env-vars.ts) sets `bull:w<jestWorkerId>` so
        // concurrent workers never cross-consume each other's jobs; @nestjs/bullmq
        // propagates this shared-root prefix to every registerQueue().
        ...(process.env.BULL_QUEUE_PREFIX ? { prefix: process.env.BULL_QUEUE_PREFIX } : {}),
      }),
    }),
    BullModule.registerQueue({ name: 'runs-default' }, { name: 'runs-high' }, { name: 'runs-low' }, { name: 'usage-retry' }),
    AgentsModule,
    AlertsModule,
    BillingModule,
    ConsentModule,
    ConversationModule,
    AssistConfigModule,
    AssistModule,
    McpModule,
    McpServersModule,
    OauthModule,
    AuthModule,
    ConnectorAppsModule,
    ConnectorsModule,
    CategoriesModule,
    ComponentAIMetadataModule,
    CostModule,
    ComponentAssistModule,
    ComponentsModule,
    DashboardModule,
    DependencyGraphModule,
    FlowDiagnosisModule,
    FlowRunVertexResultsModule,
    FlowsModule,
    FlowTodosModule,
    NotificationsCenterModule,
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
    SlackWebhookModule,
    SqsModule,
    KafkaModule,
    PubSubModule,
    PlatformSettingsModule,
    RateLimitsModule,
    TiersModule,
  ],
  controllers: [AppController],
  providers: [
    AppService,
    // SECURITY: global guard order matters — APP_GUARD providers run in
    // registration order, BEFORE any controller-scoped @UseGuards. The pipeline
    // is: rate-limit → authenticate (populate request.user) → authorize.
    // 1) RateLimitGuard (ThrottlerGuard) — cheapest, reject floods before auth work.
    { provide: APP_GUARD, useClass: RateLimitGuard },
    // 2) AccessTokenGuard — authentication. Populates request.user from the JWT
    //    so the authz guard below can evaluate it. @Public() routes skip it.
    { provide: APP_GUARD, useClass: AccessTokenGuard },
    // 3) PermissionsRESTGuard — authorization, DENY-BY-DEFAULT (svc-auth-rbac.md
    //    HIGH). Registering it globally closes the gap where a controller that
    //    forgets @UseGuards(PermissionsRESTGuard) silently bypasses RBAC. A route
    //    with no @RequirePermissions is rejected unless it explicitly opts out
    //    with @NoPermissionCheck() (keep authn, skip authz) or @Public() (skip
    //    both). AuthRouteAuditService asserts at boot that every route carries
    //    one of those, so a new guard-less route fails fast instead of leaking.
    { provide: APP_GUARD, useClass: PermissionsRESTGuard },
    // 4) PasswordChangeRequiredGuard — PL-1. Runs last so request.user exists;
    //    rejects flagged users everywhere except @AllowedDuringPasswordChange.
    { provide: APP_GUARD, useClass: PasswordChangeRequiredGuard },
    // SECURITY (shared-dto MEDIUM-4): without a global ClassSerializerInterceptor
    // every @Exclude() on an entity/DTO is inert and would silently serialize
    // secret/PII columns (e.g. Agent.sessionTokenHash) into responses. Register
    // it globally so @Exclude / @Expose / @Transform are honored everywhere.
    // Most svc endpoints return hand-built plain-object DTOs (passed through
    // untouched); this protects any endpoint that returns a raw class instance.
    { provide: APP_INTERCEPTOR, useClass: ClassSerializerInterceptor },
    // SHUTDOWN-DRAIN-HANG: closes this module's own queue instances — see bullmqShutdownGuard.ts.
    bullmqQueueShutdownGuardProvider(['runs-default', 'runs-high', 'runs-low', 'usage-retry']),
  ],
})
export class AppModule {}
