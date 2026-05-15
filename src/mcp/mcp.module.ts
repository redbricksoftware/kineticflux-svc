import { Module, OnModuleInit } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ComponentsModule } from '../components/components.module';
import { ComponentService } from '../components/services/component.service';
import { ComponentAIMetadataModule } from '../component-ai-metadata/component-ai-metadata.module';
import { ComponentAIMetadataService } from '../component-ai-metadata/services/component-ai-metadata.service';
import { FlowsModule } from '../flows/flows.module';
import { FlowService } from '../flows/services/flow.service';
import { TemplatesModule } from '../templates/templates.module';
import { TemplateService } from '../templates/services/template.service';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { SecretRefService } from '../secretRefs/services/secretRef.service';
import { OrganizationModule } from '../organization/organization.module';
import { MembershipService } from '../organization/services/membership.service';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { ASSIST_TOOLS } from '../assist/tools/registry';
import { McpController } from './controllers/mcp.controller';
import { McpService } from './services/mcp.service';
import { McpToolDispatcher, MCP_TOOLS_TOKEN, MCP_TOOL_SERVICES_TOKEN } from './services/mcp-tool-dispatcher.service';
import { McpAuditService } from './services/mcp-audit.service';

@Module({
  imports: [
    AuthModule,
    ComponentsModule,
    ComponentAIMetadataModule,
    FlowsModule,
    TemplatesModule,
    SecretRefsModule,
    OrganizationModule,
  ],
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
      useFactory: (
        components: ComponentService,
        flows: FlowService,
        templates: TemplateService,
        secretRefs: SecretRefService,
        componentAiMetadata: ComponentAIMetadataService,
      ) => ({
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
