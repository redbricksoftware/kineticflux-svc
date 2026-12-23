import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module.js';
import { ComponentsModule } from '../components/components.module.js';
import { ComponentService } from '../components/services/component.service.js';
import { ComponentAIMetadataModule } from '../component-ai-metadata/component-ai-metadata.module.js';
import { ComponentAIMetadataService } from '../component-ai-metadata/services/component-ai-metadata.service.js';
import { FlowsModule } from '../flows/flows.module.js';
import { FlowService } from '../flows/services/flow.service.js';
import { TemplatesModule } from '../templates/templates.module.js';
import { TemplateService } from '../templates/services/template.service.js';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { SecretRefService } from '../secretRefs/services/secretRef.service.js';
import { AssistConfigModule } from '../assist-config/assist-config.module.js';
import { ConnectorsModule } from '../connectors/connectors.module.js';
import { ConnectorInstanceService } from '../connectors/services/connectorInstance.service.js';
import { ConnectorRegistryService } from '../connectors/services/connectorRegistry.service.js';
import { CostModule } from '../cost/cost.module.js';
import { BudgetModule } from '../budget/budget.module.js';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { RunsModule } from '../runs/runs.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { AssistController } from './controllers/assist.controller.js';
import { OrgAssistController } from './controllers/org-assist.controller.js';
import { SecretsFromFormController } from './controllers/secrets-from-form.controller.js';
import { AssistOrgConfig } from '@kineticflux/shared-dto';
import { AssistConversation } from './entities/assist-conversation.entity.js';
import { AssistMessage } from './entities/assist-message.entity.js';
import { AssistTurnLease } from './entities/assist-turn-lease.entity.js';
import { AssistUndoSnapshot } from './entities/assist-undo-snapshot.entity.js';
import { AssistService } from './services/assist.service.js';
import { AssistTurnLock } from './services/assist-turn-lock.service.js';
import { AssistUndoService } from './services/assist-undo.service.js';
import { AssistStreamService } from './services/assist-stream.service.js';
import { CanvasSummaryService } from './services/canvas-summary.service.js';
import { CostCalculatorService } from './services/cost-calculator.service.js';
import { FlowTemplateContextService } from './services/flow-template-context.service.js';
import { SecretFromFormService } from './services/secret-from-form.service.js';
import { AssistCompactionService } from './services/assist-compaction.service.js';
import { AssistUsageModule } from './usage/assistUsage.module.js';
import { OrgConversationTitleService } from './services/org-conversation-title.service.js';

@Module({
  imports: [
    AuthModule,
    ComponentsModule,
    ComponentAIMetadataModule,
    FlowsModule,
    TemplatesModule,
    SecretRefsModule,
    TypeOrmModule.forFeature([AssistConversation, AssistMessage, AssistTurnLease, AssistUndoSnapshot]),
    TypeOrmModule.forFeature([AssistConversation, AssistMessage, AssistUndoSnapshot, AssistOrgConfig], 'read'),
    forwardRef(() => AssistConfigModule),
    ConnectorsModule,
    CostModule,
    BudgetModule,
    // Assist meters every LLM call it makes on token-svc. The recorder moved out
    // to its own tiny module so TemplatesModule can reach it too — AssistModule
    // imports TemplatesModule, so the reverse edge would be a cycle. See
    // usage/assistUsage.module.ts.
    AssistUsageModule,
    // TokenSvcModule exports TokenSvcClientService and imports neither
    // AssistModule nor AssistConfigModule, so this edge adds no cycle. Still
    // needed directly: services here inject TokenSvcClientService for
    // non-metering calls (balance/budget reads).
    TokenSvcModule,
    RunsModule,
  ],
  controllers: [AssistController, OrgAssistController, SecretsFromFormController],
  providers: [
    KFEventEmitterV2,
    CostCalculatorService,
    CanvasSummaryService,
    FlowTemplateContextService,
    AssistStreamService,
    AssistService,
    AssistTurnLock,
    AssistUndoService,
    AssistCompactionService,
    OrgConversationTitleService,
    SecretFromFormService,
    // String-token bindings: AssistService injects cross-module services via
    // these tokens so the dependency edges live only in the module config —
    // keeps the service file free of direct imports that would otherwise
    // pull a (potentially circular) module surface in.
    { provide: 'FlowsService', useExisting: FlowService },
    { provide: 'TemplatesService', useExisting: TemplateService },
    { provide: 'SecretRefsService', useExisting: SecretRefService },
    { provide: 'ComponentsService', useExisting: ComponentService },
    { provide: 'ComponentAIMetadataService', useExisting: ComponentAIMetadataService },
    { provide: 'ConnectorInstanceService', useExisting: ConnectorInstanceService },
    { provide: 'ConnectorRegistryService', useExisting: ConnectorRegistryService },
  ],
  // AssistUsageModule is RE-EXPORTED rather than merely imported: consumers that
  // already import AssistModule for other reasons (ComponentAssistModule, the
  // pro-service-quote module) keep resolving AssistUsageRecorder unchanged, so
  // the extraction is invisible to them. New consumers that need only metering
  // — TemplatesModule — import AssistUsageModule directly instead.
  exports: [CostCalculatorService, CanvasSummaryService, FlowTemplateContextService, AssistStreamService, AssistService, AssistUndoService, AssistUsageModule],
})
export class AssistModule {}
