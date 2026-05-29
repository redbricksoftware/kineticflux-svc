import { Module, OnModuleInit } from '@nestjs/common';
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
import { OrganizationModule } from '../organization/organization.module.js';
import { MembershipService } from '../organization/services/membership.service.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { ASSIST_TOOLS } from '../assist/tools/registry.js';
import { McpController } from './controllers/mcp.controller.js';
import { McpService } from './services/mcp.service.js';
import { McpToolDispatcher, MCP_TOOLS_TOKEN, MCP_TOOL_SERVICES_TOKEN } from './services/mcp-tool-dispatcher.service.js';
import { McpAuditService } from './services/mcp-audit.service.js';

@Module({
  imports: [AuthModule, ComponentsModule, ComponentAIMetadataModule, FlowsModule, TemplatesModule, SecretRefsModule, OrganizationModule],
  controllers: [McpController],
  providers: [
    KFEventEmitterV2,
    McpService,
    McpToolDispatcher,
    McpAuditService,
    { provide: MCP_TOOLS_TOKEN, useValue: ASSIST_TOOLS },
    {
      provide: MCP_TOOL_SERVICES_TOKEN,
      inject: [ComponentService, FlowService, TemplateService, SecretRefService, ComponentAIMetadataService],
      useFactory: (components: ComponentService, flows: FlowService, templates: TemplateService, secretRefs: SecretRefService, componentAiMetadata: ComponentAIMetadataService) => ({
        components,
        flows,
        templates,
        secretRefs,
        componentAiMetadata,
      }),
    },
    { provide: 'MembershipService', useExisting: MembershipService },
    { provide: 'FlowsService', useExisting: FlowService },
  ],
})
export class McpModule implements OnModuleInit {
  constructor(private readonly dispatcher: McpToolDispatcher) {}

  onModuleInit(): void {
    this.dispatcher.validateRegistry();
  }
}
