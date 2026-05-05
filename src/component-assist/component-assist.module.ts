import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ComponentsModule } from '../components/components.module';
import { ComponentService } from '../components/services/component.service';
import { ComponentAIMetadataModule } from '../component-ai-metadata/component-ai-metadata.module';
import { ComponentAIMetadataService } from '../component-ai-metadata/services/component-ai-metadata.service';
import { FlowsModule } from '../flows/flows.module';
import { FlowService } from '../flows/services/flow.service';
import { AssistModule } from '../assist/assist.module';
import { AssistConfigModule } from '../assist-config/assist-config.module';
import { ComponentAssistController } from './controllers/component-assist.controller';
import { ComponentAssistService } from './services/component-assist.service';

@Module({
  imports: [AuthModule, ComponentsModule, ComponentAIMetadataModule, FlowsModule, AssistModule, AssistConfigModule],
  controllers: [ComponentAssistController],
  // String-token bindings re-declared locally so this module is self-sufficient.
  // AssistModule has identical bindings for AssistService, but Nest doesn't
  // inherit string-token providers across module boundaries.
  providers: [ComponentAssistService, { provide: 'FlowsService', useExisting: FlowService }, { provide: 'ComponentsService', useExisting: ComponentService }, { provide: 'ComponentAIMetadataService', useExisting: ComponentAIMetadataService }],
  exports: [ComponentAssistService],
})
export class ComponentAssistModule {}
