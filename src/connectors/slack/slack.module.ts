import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Trigger } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../../secretRefs/secretRefs.module.js';
import { RunsModule } from '../../runs/runs.module.js';
import { SlackEventsTriggerController } from './slack-events-trigger.controller.js';

/**
 * Webhook-ingress module for the Slack Events trigger.
 *
 * Auth (ConnectorInstance) is handled by the generic connectors module.
 * This module owns ONLY the webhook ingress controller for Slack Events API
 * payloads.
 *
 * The controller is @Public() (unauthenticated at the JWT layer) because
 * signature verification using the stored signingSecretRef IS the auth.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Trigger]),
    TypeOrmModule.forFeature([Trigger], 'read'),
    SecretRefsModule,
    RunsModule,
  ],
  controllers: [SlackEventsTriggerController],
})
export class SlackWebhookModule {}
