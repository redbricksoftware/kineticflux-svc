import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ComponentsModule } from '../components/components.module.js';
import { ComponentService } from '../components/services/component.service.js';
import { ComponentAIMetadataModule } from '../component-ai-metadata/component-ai-metadata.module.js';
import { ComponentAIMetadataService } from '../component-ai-metadata/services/component-ai-metadata.service.js';
import { FlowsModule } from '../flows/flows.module.js';
import { FlowService } from '../flows/services/flow.service.js';
import { AssistModule } from '../assist/assist.module.js';
import { AssistConfigModule } from '../assist-config/assist-config.module.js';
import { BudgetModule } from '../budget/budget.module.js';
import { ComponentAssistController } from './controllers/component-assist.controller.js';
import { ComponentAssistService } from './services/component-assist.service.js';

@Module({
  // SECURITY (XC-dos-limits-F1): BudgetModule added so ComponentAssistService
  // can enforce the per-org LLM budget cap on platform/org-funded popover calls.
  //
  // AssistUsageRecorder (this surface meters its LLM spend on token-svc) comes
  // from the AssistModule import already here, which exports it — so the popover
  // and the panel share one wire builder and no new module edge is needed.
  imports: [AuthModule, ComponentsModule, ComponentAIMetadataModule, FlowsModule, AssistModule, AssistConfigModule, BudgetModule],
  controllers: [ComponentAssistController],
  // String-token bindings re-declared locally so this module is self-sufficient.
  // AssistModule has identical bindings for AssistService, but Nest doesn't
  // inherit string-token providers across module boundaries.
  providers: [ComponentAssistService, { provide: 'FlowsService', useExisting: FlowService }, { provide: 'ComponentsService', useExisting: ComponentService }, { provide: 'ComponentAIMetadataService', useExisting: ComponentAIMetadataService }],
  exports: [ComponentAssistService],
})
export class ComponentAssistModule {}
