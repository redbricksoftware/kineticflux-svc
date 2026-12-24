// svc/src/agents/agents.module.ts
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { makeRedisClient, streamRedisUrl, WITHOUT_COMMAND_TIMEOUT } from '../shared/redisClientFactory.js';
import { Agent, AgentSecretDelivery, FlowRun, Flow, FlowVersion, SecretAccessLog, SecretRef } from '@kineticflux/shared-dto';
import { AgentAuthService } from './services/agentAuth.service.js';
import { AgentsService } from './services/agents.service.js';
import { AgentRuntimeService, AGENT_STREAM_REDIS_CLIENT } from './services/agentRuntime.service.js';
import { AgentBearerGuard } from './guards/agentBearer.guard.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { AgentsAdminController } from './controllers/agentsAdmin.controller.js';
import { AgentRegisterController } from './controllers/agentRegister.controller.js';
import { AgentRuntimeController } from './controllers/agentRuntime.controller.js';
import { AGENT_CHANGES_REDIS_SUB_FACTORY, AgentDispatcherService } from './services/agentDispatcher.service.js';
import { AgentStreamController } from './controllers/agentStream.controller.js';
import { BudgetModule } from '../budget/budget.module.js';
import { ArtifactsModule } from '../artifacts/artifacts.module.js';
import { OrgVaultModule } from '../orgVault/orgVault.module.js';
import { AgentReplySealer, HpkeAgentReplySealer } from './services/agentReplySealer.service.js';
import { AgentSecretsService } from './services/agentSecrets.service.js';
import { ConnectorsModule } from '../connectors/connectors.module.js';
import { PlatformSettingsModule } from '../platform-settings/platform-settings.module.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([Agent, AgentSecretDelivery, FlowRun, Flow, FlowVersion, SecretAccessLog]),
    TypeOrmModule.forFeature([Agent, FlowRun, Flow, FlowVersion, SecretAccessLog, SecretRef], 'read'),
    BudgetModule,
    ArtifactsModule,
    ConnectorsModule,
    PlatformSettingsModule,
    OrgVaultModule,
  ],
  providers: [
    AgentAuthService,
    AgentsService,
    AgentRuntimeService,
    AgentSecretsService,
    { provide: AgentReplySealer, useClass: HpkeAgentReplySealer },
    AgentBearerGuard,
    KFEventEmitterV2,
    AgentDispatcherService,
    {
      provide: AGENT_CHANGES_REDIS_SUB_FACTORY,
      useFactory: () => () =>
        makeRedisClient('AGENT_CHANGES_REDIS_SUB', streamRedisUrl(), {
          ...WITHOUT_COMMAND_TIMEOUT,
          maxRetriesPerRequest: null,
          lazyConnect: true,
        }),
    },
    {
      // Dedicated Redis client for XADD writes to the run-events stream.
      // Mirrors the STREAM_REDIS_URL fallback chain in RunEventsModule so
      // single-Redis deployments work without extra configuration.
      provide: AGENT_STREAM_REDIS_CLIENT,
      useFactory: () =>
        makeRedisClient('AGENT_STREAM_REDIS_CLIENT', streamRedisUrl(), {
          // Log lines, which nobody waits for.
          ...WITHOUT_COMMAND_TIMEOUT,
          maxRetriesPerRequest: null,
          lazyConnect: false,
        }),
    },
  ],
  controllers: [AgentsAdminController, AgentRegisterController, AgentRuntimeController, AgentStreamController],
  exports: [AgentAuthService, AgentsService, AgentRuntimeService, AgentBearerGuard, AgentDispatcherService],
})
export class AgentsModule {}
