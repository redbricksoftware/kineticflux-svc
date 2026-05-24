import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { Redis } from 'ioredis';
import { Flow, FlowRun, FlowVersion, SecretRef, Trigger, TriggerPollCursor, WebhookDelivery } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { ConnectorsModule } from '../connectors/connectors.module';
import { RunsModule } from '../runs/runs.module';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { IB_REDIS_CLIENT } from '../runEvents/services/runEvents.service';
import { TriggersAdminController } from './controllers/triggersAdmin.controller';
import { WebhooksController } from './controllers/webhooks.controller';
import { WebhookRunsController } from './controllers/webhook-runs.controller';
import { WebhookPollApiKeyGuard } from './guards/webhook-poll-api-key.guard';
import { WebhookPollRateLimitGuard } from './guards/webhook-poll-rate-limit.guard';
import { WebhookRunsService } from './services/webhook-runs.service';
import { WebhookRateLimitGuard } from './guards/webhook-rate-limit.guard';
import { TriggerCrudService } from './services/triggerCrud.service';
import { TriggerPollScheduler, TRIGGER_POLL_QUEUE } from './services/triggerPollScheduler.service';
import { TriggerSignatureService } from './services/triggerSignature.service';
import { TriggerSyncService } from './services/triggerSync.service';
import { WebhookDeliveryService } from './services/webhookDelivery.service';
import { WebhookIngressService } from './services/webhookIngress.service';
import { AdpSharedSecretStrategy } from './strategies/adpSharedSecret.strategy';
import { ApiKeyStrategy } from './strategies/apiKey.strategy';
import { HmacSha256Strategy } from './strategies/hmacSha256.strategy';
import { NoneStrategy } from './strategies/none.strategy';
import { FlowDeletedTriggerConsumer } from './eventControllers/flow-deleted.consumer';
import { TriggerPollProcessor } from './processors/triggerPoll.processor';

const ENTITIES = [Trigger, TriggerPollCursor, WebhookDelivery, Flow, FlowVersion, FlowRun, SecretRef];

@Module({
  imports: [
    AuthModule,
    ConnectorsModule,
    RunsModule,
    SecretRefsModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
    BullModule.registerQueue(
      { name: 'runs-default' },
      { name: 'runs-high' },
      { name: 'runs-low' },
      { name: TRIGGER_POLL_QUEUE },
    ),
  ],
  controllers: [TriggersAdminController, WebhooksController, WebhookRunsController],
  providers: [
    ApiKeyStrategy,
    HmacSha256Strategy,
    AdpSharedSecretStrategy,
    NoneStrategy,
    TriggerSignatureService,
    WebhookDeliveryService,
    WebhookIngressService,
    TriggerCrudService,
    TriggerPollScheduler,
    TriggerPollProcessor,
    TriggerSyncService,
    KFEventEmitterV2,
    WebhookRateLimitGuard,
    WebhookPollApiKeyGuard,
    WebhookPollRateLimitGuard,
    WebhookRunsService,
    FlowDeletedTriggerConsumer,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
        }),
    },
  ],
  exports: [TriggerCrudService, TriggerPollScheduler, TriggerSyncService, WebhookIngressService],
})
export class TriggersModule {}
