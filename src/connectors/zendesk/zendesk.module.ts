import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Trigger } from '@kineticflux/shared-dto';
import { SecretRefsModule } from '../../secretRefs/secretRefs.module';
import { RunsModule } from '../../runs/runs.module';
import { ZendeskEventsTriggerController } from './zendesk-events-trigger.controller';

/**
 * Webhook-ingress module for Zendesk event triggers.
 *
 * Auth (ConnectorInstance) is now handled entirely by the generic
 * connectors module — this module owns ONLY the webhook ingress controller.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Trigger]),
    TypeOrmModule.forFeature([Trigger], 'read'),
    SecretRefsModule,
    RunsModule,
  ],
  controllers: [ZendeskEventsTriggerController],
})
export class ZendeskModule {}
