import { Injectable } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { LessThan, DataSource, EntityManager, MoreThan, Repository } from 'typeorm';
import type { QueryDeepPartialEntity } from 'typeorm';
import { Conversation } from '@kineticflux/shared-dto/conversations/conversation.entity';
import { ConversationMessage } from '@kineticflux/shared-dto/conversations/conversationMessage.entity';
import { ChannelKindENUM, ConversationRoleENUM, PrincipalTypeENUM } from '@kineticflux/shared-dto/enums/conversation.enum';
import { CONVERSATION_WINDOW_MAX } from '@kineticflux/shared-dto/conversations/internal-conversation.dto';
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

/** The highest value of the `seq` column (integer). Postgres refuses a comparison with a higher one. */
const MAX_SEQ = 2_147_483_647;

@Injectable()
export class ConversationService {
  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    @InjectRepository(ConversationMessage)
    private readonly messages: Repository<ConversationMessage>,
    @InjectRepository(Conversation)
    private readonly conversations: Repository<Conversation>,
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
      const rows = await m.query<Array<{ max: number }>>(`SELECT COALESCE(MAX(seq), 0) AS max FROM conversation_messages WHERE "conversationId" = $1`, [convo.conversationId]);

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

  /**
   * Without `afterSeq`: the latest n messages above the summary watermark, in `order`.
   * With it: the oldest n messages with a higher seq, ascending, whether summarized or
   * not. That is how the runner walks through everything it has not summarized yet.
   *
   * Reads the primary. The caller has often just appended, and a window from a replica
   * that lags behind lacks that turn; the summary would then be saved without it.
   */
  async loadWindow(input: { organizationId: string; sessionId: string; flowId: string; n: number; order: 'ASC' | 'DESC'; afterSeq?: number }): Promise<ConversationWindowResponseDTO> {
    const { afterSeq } = input;
    const forward = afterSeq !== undefined;
    const honoured = forward ? { afterSeq } : {};
    const n = Math.min(input.n, CONVERSATION_WINDOW_MAX);

    const convo = await this.conversations.findOne({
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
        ...honoured,
      };
    }

    // Fetch n+1 to determine whether there are more rows beyond the window.
    const rows = await this.messages.find({
      where: {
        organizationId: input.organizationId,
        conversationId: convo.conversationId,
        ...(forward ? { seq: MoreThan(Math.min(afterSeq, MAX_SEQ)) } : {}),
      },
      order: { seq: forward ? 'ASC' : 'DESC' },
      take: n + 1,
    });

    const hasMore = rows.length > n;
    const page = rows.slice(0, n);
    let ordered = page;
    if (!forward) {
      // Drop anything at or below the summary watermark.
      ordered = page.filter((r) => r.seq > convo.summarizedThroughSeq);
      if (input.order === 'ASC') ordered.reverse();
    }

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
      ...honoured,
    };
  }

  /** Only if it goes further than the one that is stored: of two runs at once the slower one has read less. (svc-046-02) */
  async saveSummary(input: { organizationId: string; conversationId: string; summary: string; summarizedThroughSeq: number }): Promise<void> {
    // Use the default (write) DataSource repo — this is a mutation.
    const { affected } = await this.ds
      .getRepository(Conversation)
      .update({ conversationId: input.conversationId, organizationId: input.organizationId, summarizedThroughSeq: LessThan(input.summarizedThroughSeq) }, { summary: input.summary, summarizedThroughSeq: input.summarizedThroughSeq });
    if (!affected) return;
    this.events.emit('conversation.summarized', {
      organizationId: input.organizationId,
      conversationId: input.conversationId,
      summarizedThroughSeq: input.summarizedThroughSeq,
    });
  }
}
