import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowRunVertexResult, FlowSecretBinding, FlowVersion, RoleMembership, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { ComponentsModule } from '../components/components.module.js';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { TriggersModule } from '../triggers/triggers.module.js';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { TiersModule } from '../tiers/tiers.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { FlowController } from './controllers/flow.controller.js';
import { FlowVersionController } from './controllers/flowVersion.controller.js';
import { LastRunOutputController } from './controllers/last-run-output.controller.js';
import { FlowGraphValidator } from './services/flowGraph.validator.js';
import { FlowLockService } from './services/flowLock.service.js';
import { FlowRetentionService } from './services/flowRetention.service.js';
import { FlowService } from './services/flow.service.js';
import { FlowVersionService } from './services/flowVersion.service.js';
import { LastRunOutputService } from './services/last-run-output.service.js';

const ENTITIES = [Flow, FlowSecretBinding, FlowVersion, RoleMembership, SecretRef, FlowRun, FlowRunVertexResult];

@Module({
  imports: [AuthModule, ComponentsModule, ArtifactsModule, TriggersModule, SecretRefsModule, TiersModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [FlowController, FlowVersionController, LastRunOutputController],
  providers: [FlowService, FlowVersionService, FlowLockService, FlowGraphValidator, KFEventEmitterV2, FlowRetentionService, LastRunOutputService],
  exports: [FlowService, FlowVersionService],
})
export class FlowsModule {}
