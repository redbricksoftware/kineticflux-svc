import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { LlmProvider } from '../llm/types.js';
import { AssistConversation } from '../entities/assist-conversation.entity.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CostCalculatorService } from './cost-calculator.service.js';
import type { SseSink } from './assist-stream.service.js';

const TITLE_SYSTEM_PROMPT = 'Generate a short conversation title (at most 8 words) for a chat that opens with the following user message. Reply with the title only — no quotes, no trailing punctuation, same language as the message.';

/** Strip quotes/newlines, collapse whitespace, cap at 80 chars. Empty → null. */
export function sanitizeTitle(raw: string): string | null {
  const firstLine = raw.split('\n')[0] ?? '';
  const cleaned = firstLine
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 80 ? cleaned.slice(0, 80).trimEnd() : cleaned;
}

@Injectable()
export class OrgConversationTitleService {
  private readonly logger = new Logger(OrgConversationTitleService.name);

  constructor(
    @InjectRepository(AssistConversation) private readonly convRepo: Repository<AssistConversation>,
    private readonly events: KFEventEmitterV2,
    private readonly cost: CostCalculatorService,
  ) {}

  /**
   * Fire-once title generation for a freshly created ORG conversation. Runs
   * CONCURRENTLY with the turn (emitDone closes the sink, so this must land
   * mid-stream). Never throws — the creation-time fallback title stands on
   * any failure. Timeout-bounded so the caller's post-turn await is cheap.
   */
  async generateAndPersist(params: { provider: LlmProvider; modelId: string; orgId: string; conversationId: string; userText: string; sink: SseSink }): Promise<void> {
    try {
      const res = await params.provider.complete(
        {
          modelId: params.modelId,
          system: { text: TITLE_SYSTEM_PROMPT, cacheable: false },
          messages: [{ role: 'user', content: [{ kind: 'text', text: params.userText.slice(0, 2000) }] }],
          maxOutputTokens: 32,
        },
        AbortSignal.timeout(10_000),
      );
      const title = sanitizeTitle(res.text);
      if (!title) return;
      await this.convRepo.update({ id: params.conversationId, organizationId: params.orgId }, { title });
      const inputTokens = res.usage.inputTokens;
      const outputTokens = res.usage.outputTokens;
      const costUsd = this.cost.isKnownModel(params.modelId) ? this.cost.calculate({ modelId: params.modelId, inputTokens, outputTokens, cacheCreationTokens: 0, cacheReadTokens: 0 }).costUsd : '0.000000';
      this.events.emit(ASSIST_EVENTS.CONVERSATION_TITLED, { conversationId: params.conversationId, organizationId: params.orgId, title, inputTokens, outputTokens, costUsd, modelId: params.modelId });
      params.sink.emit({ type: 'conversation-title', messageId: '', conversationId: params.conversationId, title });
    } catch (e) {
      this.logger.warn(`title generation failed conversation=${params.conversationId}: ${(e as Error).message}`);
    }
  }
}
