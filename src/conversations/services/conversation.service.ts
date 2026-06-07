import { Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ConversationMessage } from '@kineticflux/shared-dto/conversations/conversationMessage.entity';
import { ChannelKindENUM, ConversationRoleENUM, PrincipalTypeENUM } from '@kineticflux/shared-dto/enums/conversation.enum';
import type { ConversationWindowResponseDTO, ConversationAppendResponseDTO } from '@kineticflux/shared-dto/conversations/internal-conversation.dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';

export interface AppendMessageInput {
  role: ConversationRoleENUM;
  text: string;
  senderName?: string;
  senderPrincipalId?: string;
  senderPrincipalType?: PrincipalTypeENUM;
  contentBlocks?: Record<string, unknown>[];
}

export interface AppendInput {
  organizationId: string;
  sessionId: string;
  flowId: string;
  flowRunId: string;
  channelKind: ChannelKindENUM;
  channelRef: Record<string, unknown>;
  messages: AppendMessageInput[];
}

@Injectable()
export class ConversationService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    @InjectRepository(ConversationMessage, 'read')
    private readonly msgsRead: Repository<ConversationMessage>,
    @InjectRepository(Conversation, 'read')
    private readonly convoRead: Repository<Conversation>,
    private readonly events: KFEventEmitterV2,
  ) {}

  async append(input: AppendInput): Promise<ConversationAppendResponseDTO> {
    const result = await this.ds.transaction(async (m: EntityManager) => {
      // Upsert the conversation row by the (organizationId, flowId, sessionId) unique key.
      // Cast via `as unknown as QueryDeepPartialEntity<Conversation>` to satisfy TypeORM's
      // upsert generic — the jsonb channelRef column is typed as Record<string,unknown>
      // in the entity, which otherwise conflicts with the recursive _QueryDeepPartialEntity
      // constraint (same pattern as rbacSeed.service.ts).
      await m.upsert(
        Conversation,
        {
          organizationId: input.organizationId,
          flowId: input.flowId,
          sessionId: input.sessionId,
          channelKind: input.channelKind,
          channelRef: input.channelRef as unknown,
          lastMessageAt: new Date(),
        } as unknown as QueryDeepPartialEntity<Conversation>,
        { conflictPaths: ['organizationId', 'flowId', 'sessionId'], skipUpdateIfNoValuesChanged: false },
      );

      // Pessimistic-write lock ensures seq monotonicity under concurrent appends.
      const convo = await m.findOne(Conversation, {
        where: {
          organizationId: input.organizationId,
          flowId: input.flowId,
          sessionId: input.sessionId,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!convo) throw new Error('conversation upsert failed — row not found after upsert');

      // Derive the current max seq; COALESCE so a brand-new conversation starts at 0.
      const rows = (await m.query(
        `SELECT COALESCE(MAX(seq), 0) AS max FROM conversation_messages WHERE "conversationId" = $1`,
        [convo.conversationId],
      )) as Array<{ max: number }>;

      let seq = Number(rows[0].max);
      const appendedSeqs: number[] = [];

      for (const msg of input.messages) {
        seq += 1;
        appendedSeqs.push(seq);
        const row = m.create(ConversationMessage, {
          organizationId: input.organizationId,
          conversationId: convo.conversationId,
          flowRunId: input.flowRunId,
          seq,
          role: msg.role,
          senderName: msg.senderName ?? null,
          senderPrincipalId: msg.senderPrincipalId ?? null,
          senderPrincipalType: msg.senderPrincipalType ?? null,
          text: msg.text,
          contentBlocks: msg.contentBlocks ?? null,
        });
        await m.save(ConversationMessage, row);
      }

      await m.update(Conversation, { conversationId: convo.conversationId }, { lastMessageAt: new Date() });

      return { conversationId: convo.conversationId, appendedSeqs };
    });

    this.events.emit('conversation.message.appended', {
      organizationId: input.organizationId,
      conversationId: result.conversationId,
      flowRunId: input.flowRunId,
      count: result.appendedSeqs.length,
    });

    return result;
  }

  async loadWindow(input: {
    organizationId: string;
    sessionId: string;
    flowId: string;
    n: number;
    order: 'ASC' | 'DESC';
  }): Promise<ConversationWindowResponseDTO> {
    // All reads use the read replica.
    const convo = await this.convoRead.findOne({
      where: {
        organizationId: input.organizationId,
        flowId: input.flowId,
        sessionId: input.sessionId,
      },
    });
    if (!convo) {
      return {
        conversationId: '',
        summary: null,
        summarizedThroughSeq: 0,
        messages: [],
        hasMore: false,
      };
    }

    // Fetch n+1 to determine whether there are more rows beyond the window.
    const rows = await this.msgsRead.find({
      where: { organizationId: input.organizationId, conversationId: convo.conversationId },
      order: { seq: 'DESC' },
      take: input.n + 1,
    });

    const hasMore = rows.length > input.n;
    // Strip the sentinel row and drop anything at or below the summary watermark.
    const windowRows = rows.slice(0, input.n).filter((r) => r.seq > convo.summarizedThroughSeq);
    const ordered = input.order === 'ASC' ? windowRows.slice().reverse() : windowRows;

    return {
      conversationId: convo.conversationId,
      summary: convo.summary,
      summarizedThroughSeq: convo.summarizedThroughSeq,
      messages: ordered.map((r) => ({
        seq: r.seq,
        role: r.role,
        senderName: r.senderName,
        senderPrincipalId: r.senderPrincipalId,
        text: r.text,
        contentBlocks: r.contentBlocks,
      })),
      hasMore,
    };
  }

  async saveSummary(input: {
    organizationId: string;
    conversationId: string;
    summary: string;
    summarizedThroughSeq: number;
  }): Promise<void> {
    // Use the default (write) DataSource repo — this is a mutation.
    await this.ds.getRepository(Conversation).update(
      { conversationId: input.conversationId, organizationId: input.organizationId },
      { summary: input.summary, summarizedThroughSeq: input.summarizedThroughSeq },
    );
    this.events.emit('conversation.summarized', {
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      summarizedThroughSeq: input.summarizedThroughSeq,
    });
  }
}
