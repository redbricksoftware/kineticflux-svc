import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { Flow, FlowRun, WebhookDelivery } from '@kineticflux/shared-dto';
import { WebhookOutboundDispatcherService } from './services/webhookOutboundDispatcher.service';
import { WebhookDeliveryProcessor } from './processors/webhookDelivery.processor';
import { RunTerminalWebhookEventController } from './eventControllers/runTerminal.eventController';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';

@Module({
  imports: [TypeOrmModule.forFeature([WebhookDelivery, Flow, FlowRun]), TypeOrmModule.forFeature([Flow, FlowRun], 'read'), BullModule.registerQueue({ name: 'webhooks-delivery' }), SecretRefsModule],
  providers: [WebhookOutboundDispatcherService, WebhookDeliveryProcessor, RunTerminalWebhookEventController],
  exports: [WebhookOutboundDispatcherService],
})
export class WebhookOutboundModule {}
