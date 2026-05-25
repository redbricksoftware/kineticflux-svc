// svc/src/agents/agents.module.ts
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent, FlowRun, Flow } from '@kineticflux/shared-dto';
import { AgentAuthService } from './services/agentAuth.service';
import { AgentsService } from './services/agents.service';
import { AgentBearerGuard } from './guards/agentBearer.guard';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { AgentsAdminController } from './controllers/agentsAdmin.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Agent, FlowRun, Flow]),
    TypeOrmModule.forFeature([Agent, FlowRun, Flow], 'read'),
  ],
  providers: [AgentAuthService, AgentsService, AgentBearerGuard, KFEventEmitterV2],
  controllers: [AgentsAdminController],
  exports: [AgentAuthService, AgentsService, AgentBearerGuard],
})
export class AgentsModule {}
