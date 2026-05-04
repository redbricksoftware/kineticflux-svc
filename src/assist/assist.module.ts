import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { ComponentsModule } from '../components/components.module';
import { ComponentAIMetadataModule } from '../component-ai-metadata/component-ai-metadata.module';
import { FlowsModule } from '../flows/flows.module';
import { TemplatesModule } from '../templates/templates.module';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { AssistConversation } from './entities/assist-conversation.entity';
import { AssistMessage } from './entities/assist-message.entity';
import { CostCalculatorService } from './services/cost-calculator.service';
import { CanvasSummaryService } from './services/canvas-summary.service';
import { FlowTemplateContextService } from './services/flow-template-context.service';
import { AssistStreamService } from './services/assist-stream.service';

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
  ],
  controllers: [], // populated as controllers are added in later tasks
  providers: [KFEventEmitterV2, CostCalculatorService, CanvasSummaryService, FlowTemplateContextService, AssistStreamService], // services added in later tasks
  exports: [CostCalculatorService, CanvasSummaryService, FlowTemplateContextService, AssistStreamService],
})
export class AssistModule {}
