import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ConversationMessage } from '@kineticflux/shared-dto/conversations/conversationMessage.entity';
import { Flow } from '@kineticflux/shared-dto/runs/flow.entity';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { ConversationService } from './services/conversation.service.js';
import { ConversationInternalController } from './controllers/conversation-internal.controller.js';

@Module({
  imports: [TypeOrmModule.forFeature([Conversation, ConversationMessage, Flow, FlowRun]), TypeOrmModule.forFeature([Conversation, ConversationMessage, Flow, FlowRun], 'read')],
  controllers: [ConversationInternalController],
  providers: [KFEventEmitterV2, ConversationService],
  exports: [ConversationService],
})
export class ConversationModule {}
