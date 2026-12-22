import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { defaultRedisUrl, makeRedisClient } from '../../shared/redisClientFactory.js';
import { SHARED_REDIS_COMMAND_TIMEOUT_MS } from '../../shared/shared.constants.js';
import { Trigger } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../../secretRefs/secretRefs.module.js';
import { RunsModule } from '../../runs/runs.module.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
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
  imports: [TypeOrmModule.forFeature([Trigger]), TypeOrmModule.forFeature([Trigger], 'read'), SecretRefsModule, RunsModule],
  controllers: [ZendeskEventsTriggerController],
  providers: [
    WebhookRateLimitGuard,
    TriggerMessageIngest,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('ZendeskModule IB_REDIS_CLIENT', defaultRedisUrl(), {
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
          // Command-only client: see the rule in redisClientFactory.ts.
          commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
        }),
    },
  ],
})
export class ZendeskModule {}
