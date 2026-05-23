import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { Flow, FlowDependencyEdge, FlowSecretBinding, FlowVersion } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';

const ENTITIES = [FlowDependencyEdge, Flow, FlowVersion, FlowSecretBinding];

@Module({
  imports: [
    AuthModule,
    ScheduleModule.forRoot(),
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  controllers: [],
  providers: [KFEventEmitterV2],
  exports: [],
})
export class DependencyGraphModule {}
