import { Module, Provider } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { Flow, FlowDependencyEdge, FlowSecretBinding, FlowVersion, Organization } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { EDGE_EXTRACTOR } from './extractors/extractor.contract';
import { FlowConnectorInstanceExtractor } from './extractors/flowConnectorInstanceExtractor';
import { FlowSecretRefExtractor } from './extractors/flowSecretRefExtractor';
import { DependencyGraphService } from './services/dependencyGraph.service';
import { DependencyGraphSyncService } from './eventControllers/dependencyGraphSync.service';
import { DependencyGraphReconcilerSchedule } from './eventControllers/dependencyGraphReconciler.schedule';
import { DependencyGraphRESTController } from './controllers/dependencyGraphREST.controller';

const ENTITIES = [FlowDependencyEdge, Flow, FlowVersion, FlowSecretBinding, Organization];

// The `as Provider` casts on the EDGE_EXTRACTOR aliases work around NestJS's
// ExistingProvider type omitting `multi`; runtime supports it, types don't yet.
@Module({
  imports: [AuthModule, ScheduleModule.forRoot(), TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  controllers: [DependencyGraphRESTController],
  providers: [
    DependencyGraphService,
    DependencyGraphSyncService,
    DependencyGraphReconcilerSchedule,
    KFEventEmitterV2,
    FlowConnectorInstanceExtractor,
    FlowSecretRefExtractor,
    { provide: EDGE_EXTRACTOR, useExisting: FlowConnectorInstanceExtractor, multi: true } as Provider,
    { provide: EDGE_EXTRACTOR, useExisting: FlowSecretRefExtractor, multi: true } as Provider,
  ],
  exports: [DependencyGraphService],
})
export class DependencyGraphModule {}
