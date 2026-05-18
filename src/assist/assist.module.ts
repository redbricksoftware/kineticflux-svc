import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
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
import { AssistConfigModule } from '../assist-config/assist-config.module';
import { ConnectorsModule } from '../connectors/connectors.module';
import { ConnectorInstanceService } from '../connectors/services/connectorInstance.service';
import { CredentialSchemaService } from '../connectors/services/credentialSchema.service';
import { CredentialTestService } from '../connectors/services/credentialTest.service';
import { CostModule } from '../cost/cost.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { AssistController } from './controllers/assist.controller';
import { SecretsFromFormController } from './controllers/secrets-from-form.controller';
import { AssistConversation } from './entities/assist-conversation.entity';
import { AssistMessage } from './entities/assist-message.entity';
import { AssistService } from './services/assist.service';
import { AssistStreamService } from './services/assist-stream.service';
import { CanvasSummaryService } from './services/canvas-summary.service';
import { CostCalculatorService } from './services/cost-calculator.service';
import { FlowTemplateContextService } from './services/flow-template-context.service';
import { SecretFromFormService } from './services/secret-from-form.service';

@Module({
  imports: [
    AuthModule,
    ComponentsModule,
    ComponentAIMetadataModule,
    FlowsModule,
    TemplatesModule,
    SecretRefsModule,
    TypeOrmModule.forFeature([AssistConversation, AssistMessage]),
    TypeOrmModule.forFeature([AssistConversation, AssistMessage], 'read'),
    forwardRef(() => AssistConfigModule),
    ConnectorsModule,
    CostModule,
  ],
  controllers: [AssistController, SecretsFromFormController],
  providers: [
    KFEventEmitterV2,
    CostCalculatorService,
    CanvasSummaryService,
    FlowTemplateContextService,
    AssistStreamService,
    AssistService,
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
    { provide: 'CredentialSchemaService', useExisting: CredentialSchemaService },
    { provide: 'CredentialTestService', useExisting: CredentialTestService },
  ],
  exports: [CostCalculatorService, CanvasSummaryService, FlowTemplateContextService, AssistStreamService, AssistService],
})
export class AssistModule {}
