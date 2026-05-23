import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { Flow, FlowDependencyEdge, FlowSecretBinding, FlowVersion } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { EDGE_EXTRACTOR } from './extractors/extractor.contract';
import { FlowConnectorInstanceExtractor } from './extractors/flowConnectorInstanceExtractor';
import { FlowSecretRefExtractor } from './extractors/flowSecretRefExtractor';

const ENTITIES = [FlowDependencyEdge, Flow, FlowVersion, FlowSecretBinding];

@Module({
  imports: [
    AuthModule,
    ScheduleModule.forRoot(),
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  controllers: [],
  providers: [
    KFEventEmitterV2,
    FlowConnectorInstanceExtractor,
    FlowSecretRefExtractor,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { provide: EDGE_EXTRACTOR, useExisting: FlowConnectorInstanceExtractor, multi: true } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    { provide: EDGE_EXTRACTOR, useExisting: FlowSecretRefExtractor, multi: true } as any,
  ],
  exports: [],
})
export class DependencyGraphModule {}
