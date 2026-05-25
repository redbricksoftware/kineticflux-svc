import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowVersion, Organization } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service';
import { ArtifactsModule } from '../artifacts/artifacts.module';
import { BudgetModule } from '../budget/budget.module';
import { InternalRunnerGuard } from '../artifacts/guards/internal-runner.guard';
import { FlowExecutionController } from './controllers/flowExecution.controller';
import { FlowLatestVertexOutputController } from './controllers/flowLatestVertexOutput.controller';
import { FlowPartialRunController } from './controllers/flowPartialRun.controller';
import { InternalRunTerminalController } from './controllers/internalRunTerminal.controller';
import { RunInspectorController } from './controllers/runInspector.controller';
import { RunsController } from './controllers/runs.controller';
import { RunInspectorService } from './services/runInspector.service';
import { RunsBulkRerunService } from './services/runsBulkRerun.service';
import { RunsCancelService } from './services/runsCancel.service';
import { RunsEnqueueService } from './services/runsEnqueue.service';
import { RunsQueryService } from './services/runsQuery.service';
import { RunsRerunService } from './services/runsRerun.service';
import { VertexRunService } from './services/vertexRun.service';

const ENTITIES = [Flow, FlowRun, FlowVersion, Organization];

@Module({
  imports: [AuthModule, ArtifactsModule, BudgetModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read'), BullModule.registerQueue({ name: 'runs-default' }, { name: 'runs-high' }, { name: 'runs-low' })],
  providers: [KFEventEmitterV2, InternalRunnerGuard, RunsEnqueueService, RunsRerunService, RunsBulkRerunService, RunsCancelService, RunsQueryService, VertexRunService, RunInspectorService],
  exports: [RunsEnqueueService, RunsRerunService, RunsBulkRerunService, RunsCancelService, RunsQueryService, VertexRunService, RunInspectorService],
  controllers: [FlowExecutionController, FlowPartialRunController, InternalRunTerminalController, RunsController, RunInspectorController, FlowLatestVertexOutputController],
})
export class RunsModule {}
