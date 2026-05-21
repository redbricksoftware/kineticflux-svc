import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { FlowRun } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { CostModule } from '../cost/cost.module';
import { FlowRunVertexResultsModule } from '../flowRunVertexResults/flowRunVertexResults.module';
import { TokenSvcModule } from '../token-svc/token-svc.module';
import { RunEventsController } from './controllers/runEvents.controller';
import { RunEventsConsumerService } from './services/runEventsConsumer.service';
import { RunEventsService, IB_REDIS_CLIENT } from './services/runEvents.service';

@Module({
  imports: [AuthModule, TypeOrmModule.forFeature([FlowRun], 'read'), FlowRunVertexResultsModule, CostModule, TokenSvcModule],
  controllers: [RunEventsController],
  providers: [
    RunEventsService,
    RunEventsConsumerService,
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
