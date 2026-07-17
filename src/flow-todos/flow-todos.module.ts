import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowTodoItem, User } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { FlowTodosService } from './services/flow-todos.service.js';
import { FlowTodosController } from './controllers/flow-todos.controller.js';

const ENTITIES = [FlowTodoItem, Flow, User];

@Module({
  imports: [TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read')],
  providers: [KFEventEmitterV2, FlowTodosService],
  controllers: [FlowTodosController],
  exports: [FlowTodosService],
})
export class FlowTodosModule {}
