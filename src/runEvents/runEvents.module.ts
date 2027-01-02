import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { defaultRedisUrl, makeRedisClient, streamRedisUrl, WITHOUT_COMMAND_TIMEOUT } from '../shared/redisClientFactory.js';
import { bullmqQueueShutdownGuardProvider } from '../shared/bullmqShutdownGuard.js';
import { ShutdownCoordinator } from '../shared/shutdownCoordinator.js';
import { FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { CostModule } from '../cost/cost.module.js';
import { FlowRunVertexResultsModule } from '../flowRunVertexResults/flowRunVertexResults.module.js';
import { PlatformSettingsModule } from '../platform-settings/platform-settings.module.js';
import { TokenUseModule } from '../token-use/tokenUse.module.js';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { RUN_EVENTS_CONSUMER_REDIS_CLIENT, RUN_EVENTS_TAIL_REDIS_CLIENT, SSE_BRIDGE_REDIS_CLIENT } from './runEvents.constants.js';
import { RunEventsController } from './controllers/runEvents.controller.js';
import { RunEventsConsumerService } from './services/runEventsConsumer.service.js';
import { RunEventsService, IB_REDIS_CLIENT, STREAM_REDIS_CLIENT } from './services/runEvents.service.js';
import { RunEventsTailService } from './services/runEventsTail.service.js';
import { StreamToPubSubBridge, PUBLISH_REDIS_CLIENT } from './services/streamToPubSubBridge.service.js';
import { RunFinishedEventController } from './eventControllers/runFinished.eventController.js';
import { StepTraceFlushService } from './services/stepTraceFlush.service.js';
import { UsageRetryProcessor } from './processors/usage-retry.processor.js';

const RUN_EVENTS_CONSUMER_SHUTDOWN_GUARD = Symbol('RUN_EVENTS_CONSUMER_SHUTDOWN_GUARD');

@Module({
  imports: [
    AuthModule,
    ArtifactsModule,
    TypeOrmModule.forFeature([FlowRun], 'read'),
    TypeOrmModule.forFeature([FlowRunVertexResult], 'read'),
    FlowRunVertexResultsModule,
    PlatformSettingsModule,
    CostModule,
    TokenSvcModule,
    TokenUseModule,
    BullModule.registerQueue({ name: 'usage-retry' }),
  ],
  controllers: [RunEventsController],
  // For the gauges of /metrics.
  exports: [StepTraceFlushService],
  providers: [
    RunEventsService,
    RunEventsTailService,
    RunEventsConsumerService,
    StepTraceFlushService,
    StreamToPubSubBridge,
    RunFinishedEventController,
    KFEventEmitterV2,
    UsageRetryProcessor,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('RunEventsModule IB_REDIS_CLIENT', defaultRedisUrl(), {
          // BullMQ-shared connections require this; the persistence consumer's
          // XREADGROUP loop also benefits from leaving retry/timeout to the
          // application loop. No commandTimeout here for the same reason: this
          // client issues BLOCKING reads.
          ...WITHOUT_COMMAND_TIMEOUT,
          maxRetriesPerRequest: null,
        }),
    },
    {
      // Separate Redis client for what browser streams read, which must not block. Uses STREAM_REDIS_URL
      // when set (e.g. a dedicated Redis instance for run-events streams),
      // falling back to REDIS_URL so existing single-Redis deployments are
      // unaffected when STREAM_REDIS_URL is not configured.
      provide: STREAM_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('STREAM_REDIS_CLIENT', streamRedisUrl(), {
          ...WITHOUT_COMMAND_TIMEOUT,
          maxRetriesPerRequest: null,
          lazyConnect: false,
        }),
    },
    {
      // Dedicated Redis client for pub/sub PUBLISH calls from the
      // StreamToPubSubBridge. A client in subscribe mode cannot issue commands,
      // so publish and subscribe always use separate connections. This client
      // mirrors the STREAM_REDIS_URL fallback chain so single-Redis deployments
      // work out of the box.
      provide: PUBLISH_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('PUBLISH_REDIS_CLIENT', streamRedisUrl(), {
          // Only the background bridge waits for it, and drops an event it could not publish.
          ...WITHOUT_COMMAND_TIMEOUT,
          maxRetriesPerRequest: null,
          lazyConnect: false,
        }),
    },
    // One connection per loop that reads the stream (svc-905-03, svc-091-01). They block, so no `commandTimeout`.
    ...[RUN_EVENTS_CONSUMER_REDIS_CLIENT, SSE_BRIDGE_REDIS_CLIENT, RUN_EVENTS_TAIL_REDIS_CLIENT].map((provide) => ({
      provide,
      useFactory: () => makeRedisClient(provide, streamRedisUrl(), { ...WITHOUT_COMMAND_TIMEOUT, maxRetriesPerRequest: null, lazyConnect: false }),
    })),
    // SHUTDOWN-DRAIN-HANG: drains the stream consumer with the BullMQ workers,
    // while the usage-retry queue it enqueues onto is still open.
    {
      provide: RUN_EVENTS_CONSUMER_SHUTDOWN_GUARD,
      useFactory: (coordinator: ShutdownCoordinator, consumer: RunEventsConsumerService, stepTraces: StepTraceFlushService): boolean => {
        coordinator.register({ label: 'stream:run-events', phase: 'consumer', close: () => consumer.onApplicationShutdown(), force: () => consumer.abandonDrain() });
        // Nothing to release: an upload that is cut off is made again by another server.
        coordinator.register({ label: 'step-traces', phase: 'consumer', close: () => stepTraces.drain(), force: () => undefined });
        return true;
      },
      inject: [ShutdownCoordinator, RunEventsConsumerService, StepTraceFlushService],
    },
    // SHUTDOWN-DRAIN-HANG: closes this module's own queue instances — see bullmqShutdownGuard.ts.
    bullmqQueueShutdownGuardProvider(['usage-retry']),
  ],
})
export class RunEventsModule {}
