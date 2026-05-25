// svc/src/agents/agents.module.ts
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent, FlowRun, Flow } from '@kineticflux/shared-dto';

@Module({
  imports: [
    TypeOrmModule.forFeature([Agent, FlowRun, Flow]),
    TypeOrmModule.forFeature([Agent, FlowRun, Flow], 'read'),
  ],
  providers: [],
  controllers: [],
  exports: [],
})
export class AgentsModule {}
