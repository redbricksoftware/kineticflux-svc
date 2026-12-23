import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { defaultRedisUrl, makeRedisClient } from '../../shared/redisClientFactory.js';
import { SHARED_REDIS_COMMAND_TIMEOUT_MS } from '../../shared/shared.constants.js';
import { Flow, FlowVersion, Trigger, WebhookDelivery } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../../secretRefs/secretRefs.module.js';
import { RunsModule } from '../../runs/runs.module.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { VendorWebhookDeliveries } from '../../triggers/services/vendorWebhookDeliveries.service.js';
import { WebhookDeliveryService } from '../../triggers/services/webhookDelivery.service.js';
import { WebhookIgnoredEvents } from '../../triggers/services/webhookIgnoredEvents.service.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';
import { TriggerMessageIngest } from '../../triggers/services/triggerMessageIngest.service.js';
import { ZendeskEventsTriggerController } from './zendesk-events-trigger.controller.js';

/**
 * Webhook-ingress module for Zendesk event triggers.
 *
 * Auth (ConnectorInstance) is now handled entirely by the generic
 * connectors module — this module owns ONLY the webhook ingress controller.
 *
 * IB_REDIS_CLIENT is provided here so WebhookRateLimitGuard can perform per-
 * trigger + per-IP rate limiting (XC-webhooks-ingress-F4), and for TriggerMessageIngest.
 */
@Module({
  imports: [TypeOrmModule.forFeature([Trigger, WebhookDelivery]), TypeOrmModule.forFeature([Trigger, Flow, FlowVersion], 'read'), SecretRefsModule, RunsModule],
  controllers: [ZendeskEventsTriggerController],
  providers: [
    WebhookRateLimitGuard,
    WebhookDeliveryService,
    WebhookIgnoredEvents,
    VendorWebhookDeliveries,
    TriggerMessageIngest,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('ZendeskModule IB_REDIS_CLIENT', defaultRedisUrl(), {
          maxRetriesPerRequest: null,
          // Command-only client: see the rule in redisClientFactory.ts.
          commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
        }),
    },
  ],
})
export class ZendeskModule {}
