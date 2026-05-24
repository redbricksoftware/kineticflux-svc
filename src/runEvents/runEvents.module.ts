import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { Redis } from 'ioredis';
import { FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { ArtifactsModule } from '../artifacts/artifacts.module';
import { CostModule } from '../cost/cost.module';
import { FlowRunVertexResultsModule } from '../flowRunVertexResults/flowRunVertexResults.module';
import { TokenSvcModule } from '../token-svc/token-svc.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { RunEventsController } from './controllers/runEvents.controller';
import { RunEventsConsumerService } from './services/runEventsConsumer.service';
import { RunEventsService, IB_REDIS_CLIENT } from './services/runEvents.service';
import { StepTraceFlushService } from './services/stepTraceFlush.service';
import { UsageRetryProcessor } from './processors/usage-retry.processor';
import { UsageRetryReconciler } from './services/usage-retry-reconciler.service';

@Module({
  imports: [
    AuthModule,
    ArtifactsModule,
    TypeOrmModule.forFeature([FlowRun], 'read'),
    TypeOrmModule.forFeature([FlowRunVertexResult], 'read'),
    FlowRunVertexResultsModule,
    CostModule,
    TokenSvcModule,
    BullModule.registerQueue({ name: 'usage-retry' }),
  ],
  controllers: [RunEventsController],
  providers: [
    RunEventsService,
    RunEventsConsumerService,
    StepTraceFlushService,
    KFEventEmitterV2,
    UsageRetryProcessor,
    UsageRetryReconciler,
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          // BullMQ-shared connections require this; the persistence consumer's
          // XREADGROUP loop also benefits from leaving retry/timeout to the
          // application loop.
          maxRetriesPerRequest: null,
        }),
    },
  ],
})
export class RunEventsModule {}
