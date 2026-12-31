import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { defaultRedisUrl, makeRedisClient } from '../shared/redisClientFactory.js';
import { SHARED_REDIS_COMMAND_TIMEOUT_MS } from '../shared/shared.constants.js';
import { bullmqQueueShutdownGuardProvider } from '../shared/bullmqShutdownGuard.js';
import { Flow, FlowRun, FlowVersion, Organization, RUN_QUEUE_BY_TIER, SecretRef, Trigger, TriggerPollCursor, WebhookDelivery } from '@kineticflux/shared-dto';
import { AlertsModule } from '../alerts/alerts.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { ConnectorsModule } from '../connectors/connectors.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { IB_REDIS_CLIENT } from '../runEvents/services/runEvents.service.js';
import { TriggersAdminController } from './controllers/triggersAdmin.controller.js';
import { WebhooksController } from './controllers/webhooks.controller.js';
import { WebhookRunsController } from './controllers/webhook-runs.controller.js';
import { WebhookPollIpRateLimitGuard } from './guards/webhook-poll-ip-rate-limit.guard.js';
import { WebhookPollApiKeyGuard } from './guards/webhook-poll-api-key.guard.js';
import { WebhookPollRateLimitGuard } from './guards/webhook-poll-rate-limit.guard.js';
import { WebhookRunsService } from './services/webhook-runs.service.js';
import { WebhookRateLimitGuard } from './guards/webhook-rate-limit.guard.js';
import { TriggerCrudService } from './services/triggerCrud.service.js';
import { TriggerPollScheduler, TRIGGER_POLL_QUEUE } from './services/triggerPollScheduler.service.js';
import { TriggerMessageIngest } from './services/triggerMessageIngest.service.js';
import { TriggerStreamRuntime } from './services/triggerStreamRuntime.service.js';
import { RemoteTriggersClientService } from './services/remoteTriggersClient.service.js';
import { TriggerSignatureService } from './services/triggerSignature.service.js';
import { TriggerSyncService } from './services/triggerSync.service.js';
import { WebhookDeliveryService } from './services/webhookDelivery.service.js';
import { WebhookDeliveryPruneService } from './services/webhookDeliveryPrune.service.js';
import { WebhookDeliveryListService } from './services/webhookDeliveryList.service.js';
import { WebhookIngressService } from './services/webhookIngress.service.js';
import { WebhookIgnoredEvents } from './services/webhookIgnoredEvents.service.js';
import { WebhookHandshakeService } from './services/webhookHandshake.service.js';
import { WebhookReplayGuardService } from './services/webhookReplayGuard.service.js';
import { AdpSharedSecretStrategy } from './strategies/adpSharedSecret.strategy.js';
import { ApiKeyStrategy } from './strategies/apiKey.strategy.js';
import { CalendlySignatureStrategy } from './strategies/calendly.strategy.js';
import { HmacSha1Strategy } from './strategies/hmacSha1.strategy.js';
import { HmacSha256Strategy } from './strategies/hmacSha256.strategy.js';
import { HmacSha256Base64Strategy } from './strategies/hmacSha256Base64.strategy.js';
import { HmacSha256HexStrategy } from './strategies/hmacSha256Hex.strategy.js';
import { HubSpotV3SignatureStrategy } from './strategies/hubspotV3.strategy.js';
import { NoneStrategy } from './strategies/none.strategy.js';
import { AirtableHmacSha256Strategy } from './strategies/airtableHmacSha256.strategy.js';
import { MondayJwtStrategy } from './strategies/mondayJwt.strategy.js';
import { ShopifyHmacStrategy } from './strategies/shopify.strategy.js';
import { StripeSignatureStrategy } from './strategies/stripe.strategy.js';
import { ZoomSignatureStrategy } from './strategies/zoom.strategy.js';
import { FlowDeletedTriggerConsumer } from './eventControllers/flow-deleted.consumer.js';
import { TriggerPollProcessor } from './processors/triggerPoll.processor.js';
import { TriggerPollGate } from './services/triggerPollGate.service.js';
import { SchedulePollerService } from './services/schedulePoller.service.js';

const ENTITIES = [Trigger, TriggerPollCursor, WebhookDelivery, Flow, FlowVersion, FlowRun, SecretRef, Organization];

@Module({
  imports: [
    AlertsModule,
    AuthModule,
    ConnectorsModule,
    RunsModule,
    SecretRefsModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
    BullModule.registerQueue({ name: RUN_QUEUE_BY_TIER.DEFAULT }, { name: RUN_QUEUE_BY_TIER.HIGH }, { name: RUN_QUEUE_BY_TIER.LOW }, { name: TRIGGER_POLL_QUEUE }),
  ],
  controllers: [TriggersAdminController, WebhooksController, WebhookRunsController],
  providers: [
    ApiKeyStrategy,
    HmacSha256Strategy,
    HmacSha256Base64Strategy,
    HmacSha256HexStrategy,
    HmacSha1Strategy,
    AdpSharedSecretStrategy,
    NoneStrategy,
    AirtableHmacSha256Strategy,
    MondayJwtStrategy,
    // Vendor-native webhook signature schemes (connector-depth trigger workstream).
    // Every SignatureStrategyENUM member reachable from
    // CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES needs a provider here, or ingress
    // 500s on "Unknown signature strategy".
    StripeSignatureStrategy,
    ShopifyHmacStrategy,
    CalendlySignatureStrategy,
    ZoomSignatureStrategy,
    HubSpotV3SignatureStrategy,
    TriggerSignatureService,
    WebhookDeliveryService,
    // Cross-vendor inbound replay guard (MED-3). Chokepoint service, not a
    // per-strategy one: every SignatureStrategyENUM member inherits it.
    WebhookReplayGuardService,
    WebhookHandshakeService,
    WebhookIgnoredEvents,
    WebhookDeliveryListService,
    WebhookDeliveryPruneService,
    WebhookIngressService,
    TriggerCrudService,
    TriggerPollScheduler,
    TriggerMessageIngest,
    TriggerStreamRuntime,
    RemoteTriggersClientService,
    TriggerPollProcessor,
    TriggerPollGate,
    TriggerSyncService,
    KFEventEmitterV2,
    WebhookRateLimitGuard,
    WebhookPollIpRateLimitGuard,
    WebhookPollApiKeyGuard,
    WebhookPollRateLimitGuard,
    WebhookRunsService,
    FlowDeletedTriggerConsumer,
    // SCHEDULE-trigger poller: ~10s interval tick + per-trigger atomic claim/fire.
    SchedulePollerService,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('TriggersModule IB_REDIS_CLIENT', defaultRedisUrl(), {
          maxRetriesPerRequest: null,
          // Command-only client: see the rule in redisClientFactory.ts.
          commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
        }),
    },
    // SHUTDOWN-DRAIN-HANG: closes this module's own queue instances — see bullmqShutdownGuard.ts.
    bullmqQueueShutdownGuardProvider([RUN_QUEUE_BY_TIER.DEFAULT, RUN_QUEUE_BY_TIER.HIGH, RUN_QUEUE_BY_TIER.LOW, TRIGGER_POLL_QUEUE]),
  ],
  exports: [TriggerCrudService, TriggerPollScheduler, TriggerMessageIngest, TriggerStreamRuntime, RemoteTriggersClientService, TriggerSyncService, WebhookIngressService],
})
export class TriggersModule {}
