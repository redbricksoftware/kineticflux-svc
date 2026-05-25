// svc/src/agents/agents.module.ts
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent, FlowRun, Flow, FlowVersion } from '@kineticflux/shared-dto';
import { AgentAuthService } from './services/agentAuth.service';
import { AgentsService } from './services/agents.service';
import { AgentRuntimeService } from './services/agentRuntime.service';
import { AgentBearerGuard } from './guards/agentBearer.guard';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { AgentsAdminController } from './controllers/agentsAdmin.controller';
import { AgentRegisterController } from './controllers/agentRegister.controller';
import { AgentRuntimeController } from './controllers/agentRuntime.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([Agent, FlowRun, Flow, FlowVersion]),
    TypeOrmModule.forFeature([Agent, FlowRun, Flow, FlowVersion], 'read'),
  ],
  providers: [AgentAuthService, AgentsService, AgentRuntimeService, AgentBearerGuard, KFEventEmitterV2],
  controllers: [AgentsAdminController, AgentRegisterController, AgentRuntimeController],
  exports: [AgentAuthService, AgentsService, AgentRuntimeService, AgentBearerGuard],
})
export class AgentsModule {}
