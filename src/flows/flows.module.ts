import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowSecretBinding, SecretRef } from '@integrationbuilder/shared-dto';
import { FlowController } from './controllers/flow.controller';
import { FlowGraphValidator } from './services/flowGraph.validator';
import { FlowService } from './services/flow.service';

@Module({
  imports: [TypeOrmModule.forFeature([Flow, FlowSecretBinding, SecretRef])],
  controllers: [FlowController],
  providers: [FlowService, FlowGraphValidator],
  exports: [FlowService],
})
export class FlowsModule {}
