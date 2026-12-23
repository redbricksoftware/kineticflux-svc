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
import { SlackEventsTriggerController } from './slack-events-trigger.controller.js';
import { SlackProcessedEventsPruneScheduler } from './slack-processed-events-prune.scheduler.js';

/**
 * Webhook-ingress module for the Slack Events trigger.
 *
 * Auth (ConnectorInstance) is handled by the generic connectors module.
 * This module owns ONLY the webhook ingress controller for Slack Events API
 * payloads.
 *
 * The controller is @Public() (unauthenticated at the JWT layer) because
 * signature verification using the stored signingSecretRef IS the auth.
 *
 * IB_REDIS_CLIENT is provided here so WebhookRateLimitGuard can perform per-
 * trigger + per-IP rate limiting (XC-webhooks-ingress-F4).
 */
@Module({
  imports: [TypeOrmModule.forFeature([Trigger, WebhookDelivery]), TypeOrmModule.forFeature([Trigger, Flow, FlowVersion], 'read'), SecretRefsModule, RunsModule],
  controllers: [SlackEventsTriggerController],
  providers: [
    WebhookRateLimitGuard,
    WebhookDeliveryService,
    WebhookIgnoredEvents,
    VendorWebhookDeliveries,
    SlackProcessedEventsPruneScheduler,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('SlackWebhookModule IB_REDIS_CLIENT', defaultRedisUrl(), {
          maxRetriesPerRequest: null,
          // Command-only client: see the rule in redisClientFactory.ts.
          commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
        }),
    },
  ],
})
export class SlackWebhookModule {}
