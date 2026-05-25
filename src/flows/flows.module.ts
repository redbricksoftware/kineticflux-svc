import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowRunVertexResult, FlowSecretBinding, FlowVersion, RoleMembership, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { ComponentsModule } from '../components/components.module';
import { ArtifactsModule } from '../artifacts/artifacts.module';
import { TriggersModule } from '../triggers/triggers.module';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service';
import { FlowController } from './controllers/flow.controller';
import { FlowVersionController } from './controllers/flowVersion.controller';
import { LastRunOutputController } from './controllers/last-run-output.controller';
import { FlowGraphValidator } from './services/flowGraph.validator';
import { FlowLockService } from './services/flowLock.service';
import { FlowRetentionService } from './services/flowRetention.service';
import { FlowService } from './services/flow.service';
import { FlowVersionService } from './services/flowVersion.service';
import { LastRunOutputService } from './services/last-run-output.service';

const ENTITIES = [Flow, FlowSecretBinding, FlowVersion, RoleMembership, SecretRef, FlowRun, FlowRunVertexResult];

@Module({
  imports: [AuthModule, ComponentsModule, ArtifactsModule, TriggersModule, ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [FlowController, FlowVersionController, LastRunOutputController],
  providers: [FlowService, FlowVersionService, FlowLockService, FlowGraphValidator, KFEventEmitterV2, FlowRetentionService, LastRunOutputService],
  exports: [FlowService, FlowVersionService],
})
export class FlowsModule {}
