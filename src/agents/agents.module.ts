// svc/src/agents/agents.module.ts
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Agent, FlowRun, Flow, FlowVersion } from '@kineticflux/shared-dto';
import { AgentAuthService } from './services/agentAuth.service.js';
import { AgentsService } from './services/agents.service.js';
import { AgentRuntimeService } from './services/agentRuntime.service.js';
import { AgentBearerGuard } from './guards/agentBearer.guard.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { AgentsAdminController } from './controllers/agentsAdmin.controller.js';
import { AgentRegisterController } from './controllers/agentRegister.controller.js';
import { AgentRuntimeController } from './controllers/agentRuntime.controller.js';
import { AgentDispatcherService } from './services/agentDispatcher.service.js';
import { AgentStreamController } from './controllers/agentStream.controller.js';
import { BudgetModule } from '../budget/budget.module.js';

@Module({
  imports: [TypeOrmModule.forFeature([Agent, FlowRun, Flow, FlowVersion]), TypeOrmModule.forFeature([Agent, FlowRun, Flow, FlowVersion], 'read'), BudgetModule],
  providers: [AgentAuthService, AgentsService, AgentRuntimeService, AgentBearerGuard, KFEventEmitterV2, AgentDispatcherService],
  controllers: [AgentsAdminController, AgentRegisterController, AgentRuntimeController, AgentStreamController],
  exports: [AgentAuthService, AgentsService, AgentRuntimeService, AgentBearerGuard, AgentDispatcherService],
})
export class AgentsModule {}
