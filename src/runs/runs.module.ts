import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, Organization } from '@integrationbuilder/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { IBEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { FlowExecutionController } from './controllers/flowExecution.controller';
import { RunsController } from './controllers/runs.controller';
import { RunsEnqueueService } from './services/runsEnqueue.service';
import { RunsQueryService } from './services/runsQuery.service';
import { RunsRerunService } from './services/runsRerun.service';
import { VertexRunService } from './services/vertexRun.service';

const ENTITIES = [Flow, FlowRun, Organization];

@Module({
  imports: [
    AuthModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
    BullModule.registerQueue(
      { name: 'runs-default' },
      { name: 'runs-high' },
      { name: 'runs-low' },
    ),
  ],
  providers: [
    IBEventEmitterV2,
    RunsEnqueueService,
    RunsRerunService,
    RunsQueryService,
    VertexRunService,
  ],
  exports: [
    RunsEnqueueService,
    RunsRerunService,
    RunsQueryService,
    VertexRunService,
  ],
  controllers: [FlowExecutionController, RunsController],
})
export class RunsModule {}
