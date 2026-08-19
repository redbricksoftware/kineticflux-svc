import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { Flow, FlowRun, WebhookDelivery } from '@kineticflux/shared-dto';
import { WebhookOutboundDispatcherService } from './services/webhookOutboundDispatcher.service.js';
import { WebhookDeliveryProcessor } from './processors/webhookDelivery.processor.js';
import { RunTerminalWebhookEventController } from './eventControllers/runTerminal.eventController.js';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { WebhookCircuitBreakerService } from './services/webhookCircuitBreaker.service.js';
import { bullmqQueueShutdownGuardProvider } from '../shared/bullmqShutdownGuard.js';

// SVC-SEC-081: the queue-level rate limiter lives on the WORKER, not the
// queue registration — BullMQ's `limiter` option is a `WorkerOptions` field,
// not a `QueueOptions` field (confirmed against the installed bullmq@5.80.5
// types; `registerQueue({ limiter: ... })` does not compile). See the
// `@Processor('webhooks-delivery', { limiter: ... })` options on
// WebhookDeliveryProcessor for the actual wiring.
@Module({
  imports: [TypeOrmModule.forFeature([WebhookDelivery, Flow, FlowRun]), TypeOrmModule.forFeature([Flow, FlowRun], 'read'), BullModule.registerQueue({ name: 'webhooks-delivery' }), SecretRefsModule],
  // WebhookCircuitBreakerService injects SHARED_REDIS_CLIENT, which SharedModule
  // exports @Global — no extra import needed here.
  providers: [
    WebhookOutboundDispatcherService,
    WebhookDeliveryProcessor,
    RunTerminalWebhookEventController,
    KFEventEmitterV2,
    WebhookCircuitBreakerService,
    // SHUTDOWN-DRAIN-HANG: force-disconnects this queue's Redis connection
    // ahead of @nestjs/bullmq's own unbounded onApplicationShutdown hook — see
    // bullmqShutdownGuard.ts. The WORKER shutdown is handled separately by
    // WebhookDeliveryProcessor's own beforeApplicationShutdown.
    bullmqQueueShutdownGuardProvider(['webhooks-delivery']),
  ],
  exports: [WebhookOutboundDispatcherService],
})
export class WebhookOutboundModule {}
