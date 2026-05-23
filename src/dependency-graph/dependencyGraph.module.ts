import { Module, Provider } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { ConnectorInstance, Flow, FlowDependencyEdge, FlowSecretBinding, FlowVersion, Organization, SecretRef } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { EDGE_EXTRACTOR, type EdgeExtractor } from './extractors/extractor.contract';
import { FlowConnectorInstanceExtractor } from './extractors/flowConnectorInstanceExtractor';
import { FlowSecretRefExtractor } from './extractors/flowSecretRefExtractor';
import { DependencyGraphService } from './services/dependencyGraph.service';
import { DependencyGraphSyncService } from './eventControllers/dependencyGraphSync.service';
import { DependencyGraphReconcilerSchedule } from './eventControllers/dependencyGraphReconciler.schedule';
import { DependencyGraphRESTController } from './controllers/dependencyGraphREST.controller';

const ENTITIES = [FlowDependencyEdge, Flow, FlowVersion, FlowSecretBinding, Organization, ConnectorInstance, SecretRef];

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
    // Multi-provider injection via `useExisting` + `multi: true` silently delivers
    // a single (non-array) value in NestJS, making `this.extractors` non-iterable.
    // Use a factory instead to produce the array directly from the two singleton instances.
    {
      provide: EDGE_EXTRACTOR,
      useFactory: (a: FlowConnectorInstanceExtractor, b: FlowSecretRefExtractor): EdgeExtractor[] => [a, b],
      inject: [FlowConnectorInstanceExtractor, FlowSecretRefExtractor],
    } as Provider,
  ],
  exports: [DependencyGraphService],
})
export class DependencyGraphModule {}
