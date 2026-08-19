import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { defaultRedisUrl, makeRedisClient, streamRedisUrl } from '../shared/redisClientFactory.js';
import { bullmqQueueShutdownGuardProvider } from '../shared/bullmqShutdownGuard.js';
import { FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { CostModule } from '../cost/cost.module.js';
import { FlowRunVertexResultsModule } from '../flowRunVertexResults/flowRunVertexResults.module.js';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { RunEventsController } from './controllers/runEvents.controller.js';
import { RunEventsConsumerService } from './services/runEventsConsumer.service.js';
import { RunEventsService, IB_REDIS_CLIENT, STREAM_REDIS_CLIENT } from './services/runEvents.service.js';
import { StreamToPubSubBridge, PUBLISH_REDIS_CLIENT } from './services/streamToPubSubBridge.service.js';
import { StepTraceFlushService } from './services/stepTraceFlush.service.js';
import { UsageRetryProcessor } from './processors/usage-retry.processor.js';
import { UsageRetryReconciler } from './services/usage-retry-reconciler.service.js';

@Module({
  imports: [AuthModule, ArtifactsModule, TypeOrmModule.forFeature([FlowRun], 'read'), TypeOrmModule.forFeature([FlowRunVertexResult], 'read'), FlowRunVertexResultsModule, CostModule, TokenSvcModule, BullModule.registerQueue({ name: 'usage-retry' })],
  controllers: [RunEventsController],
  providers: [
    RunEventsService,
    RunEventsConsumerService,
    StepTraceFlushService,
    StreamToPubSubBridge,
    KFEventEmitterV2,
    UsageRetryProcessor,
    UsageRetryReconciler,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('RunEventsModule IB_REDIS_CLIENT', defaultRedisUrl(), {
          // BullMQ-shared connections require this; the persistence consumer's
          // XREADGROUP loop also benefits from leaving retry/timeout to the
          // application loop. No commandTimeout here for the same reason: this
          // client issues BLOCKING reads.
          maxRetriesPerRequest: null,
        }),
    },
    {
      // Separate Redis client for stream read operations. Uses STREAM_REDIS_URL
      // when set (e.g. a dedicated Redis instance for run-events streams),
      // falling back to REDIS_URL so existing single-Redis deployments are
      // unaffected when STREAM_REDIS_URL is not configured.
      provide: STREAM_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('STREAM_REDIS_CLIENT', streamRedisUrl(), {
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
          maxRetriesPerRequest: null,
          lazyConnect: false,
        }),
    },
    // SHUTDOWN-DRAIN-HANG: force-disconnects this queue's Redis connection
    // ahead of @nestjs/bullmq's own unbounded onApplicationShutdown hook — see
    // bullmqShutdownGuard.ts. usage-retry's WORKER shutdown is handled
    // separately by UsageRetryProcessor's own beforeApplicationShutdown.
    bullmqQueueShutdownGuardProvider(['usage-retry']),
  ],
})
export class RunEventsModule {}
