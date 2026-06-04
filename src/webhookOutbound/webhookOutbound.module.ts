import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { Flow, FlowRun, WebhookDelivery } from '@kineticflux/shared-dto';
import { WebhookOutboundDispatcherService } from './services/webhookOutboundDispatcher.service.js';
import { WebhookDeliveryProcessor } from './processors/webhookDelivery.processor.js';
import { RunTerminalWebhookEventController } from './eventControllers/runTerminal.eventController.js';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([WebhookDelivery, Flow, FlowRun]), TypeOrmModule.forFeature([Flow, FlowRun], 'read'), BullModule.registerQueue({ name: 'webhooks-delivery' }), SecretRefsModule],
  providers: [WebhookOutboundDispatcherService, WebhookDeliveryProcessor, RunTerminalWebhookEventController, KFEventEmitterV2],
  exports: [WebhookOutboundDispatcherService],
})
export class WebhookOutboundModule {}
