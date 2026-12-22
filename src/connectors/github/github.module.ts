import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { defaultRedisUrl, makeRedisClient } from '../../shared/redisClientFactory.js';
import { SHARED_REDIS_COMMAND_TIMEOUT_MS } from '../../shared/shared.constants.js';
import { Trigger } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../../secretRefs/secretRefs.module.js';
import { RunsModule } from '../../runs/runs.module.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { WebhookRateLimitGuard } from '../../triggers/guards/webhook-rate-limit.guard.js';
import { GitHubWebhookTriggerController } from './github-webhook-trigger.controller.js';

/**
 * Webhook-ingress module for GitHub event triggers.
 *
 * Auth (ConnectorInstance) is handled by the generic connectors module —
 * this module owns ONLY the webhook ingress controller.
 *
 * Provides its own IB_REDIS_CLIENT (same per-module Redis-factory pattern as
 * ConnectorsModule / TriggersModule) for the W10 delivery-dedup claim.
 */
@Module({
  imports: [TypeOrmModule.forFeature([Trigger]), TypeOrmModule.forFeature([Trigger], 'read'), SecretRefsModule, RunsModule],
  controllers: [GitHubWebhookTriggerController],
  providers: [
    WebhookRateLimitGuard,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('GitHubModule IB_REDIS_CLIENT', defaultRedisUrl(), {
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
          // Command-only client: see the rule in redisClientFactory.ts.
          commandTimeout: SHARED_REDIS_COMMAND_TIMEOUT_MS,
        }),
    },
  ],
})
export class GitHubModule {}
