import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { ComponentsModule } from '../components/components.module';
import { ComponentAIMetadataModule } from '../component-ai-metadata/component-ai-metadata.module';
import { FlowsModule } from '../flows/flows.module';
import { AssistModule } from '../assist/assist.module';
// Controller and service stubs for now — T35 fills them in
// import { ComponentAssistController } from './controllers/component-assist.controller';
// import { ComponentAssistService } from './services/component-assist.service';

@Module({
  imports: [AuthModule, ComponentsModule, ComponentAIMetadataModule, FlowsModule, AssistModule],
  controllers: [], // T35 adds ComponentAssistController
  providers: [], // T35 adds ComponentAssistService
})
export class ComponentAssistModule {}
