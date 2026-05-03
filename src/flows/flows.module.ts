import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Flow,
  FlowSecretBinding,
  SecretRef,
} from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { ComponentsModule } from '../components/components.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { FlowController } from './controllers/flow.controller';
import { FlowGraphValidator } from './services/flowGraph.validator';
import { FlowService } from './services/flow.service';

@Module({
  imports: [
    AuthModule,
    ComponentsModule,
    TypeOrmModule.forFeature([Flow, FlowSecretBinding, SecretRef]),
    TypeOrmModule.forFeature([Flow, FlowSecretBinding, SecretRef], 'read'),
  ],
  controllers: [FlowController],
  providers: [FlowService, FlowGraphValidator, KFEventEmitterV2],
  exports: [FlowService],
})
export class FlowsModule {}
