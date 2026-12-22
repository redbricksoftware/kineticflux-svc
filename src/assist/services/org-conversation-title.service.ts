import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import type { AssistProviderENUM } from '@kineticflux/shared-dto';
import { LlmResponseError, type LlmProvider, type LlmUsage } from '../llm/types.js';
import { AssistConversation } from '../entities/assist-conversation.entity.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { CostCalculatorService } from './cost-calculator.service.js';
import { AssistUsageRecorder } from '../usage/assistUsageRecorder.service.js';
import { assistTitleUsageKey } from '../usage/assistUsageIdempotencyKey.js';
import { recordPricingMiss } from '../../cost/pricingMiss.js';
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
    private readonly usageRecorder: AssistUsageRecorder,
  ) {}

  /**
   * Fire-once title generation for a freshly created ORG conversation. Runs
   * CONCURRENTLY with the turn (emitDone closes the sink, so this must land
   * mid-stream). Never throws — the creation-time fallback title stands on
   * any failure. Timeout-bounded so the caller's post-turn await is cheap.
   *
   * `llm` is the built provider client; `provider`/`modelId`/`source` describe
   * the resolved Assist config the caller used to build it, and exist so this
   * spend can be metered under the right funding arm. They are separate
   * parameters rather than the whole resolved config because this service has
   * no business holding an API key.
   */
  async generateAndPersist(params: { llm: LlmProvider; provider: AssistProviderENUM; modelId: string; source: 'user' | 'org' | 'platform'; orgId: string; conversationId: string; userText: string; sink: SseSink }): Promise<void> {
    // Set the moment the provider returns: from then on the tokens are spent and
    // owed to token-svc, whatever the title itself turns out to be worth. Held
    // outside the try so a downstream failure (an unsanitizable reply, a DB
    // write, an emit) cannot skip the meter.
    let usage: LlmUsage | null = null;
    try {
      const res = await params.llm.complete(
        {
          modelId: params.modelId,
          system: { text: TITLE_SYSTEM_PROMPT, cacheable: false },
          messages: [{ role: 'user', content: [{ kind: 'text', text: params.userText.slice(0, 2000) }] }],
          // Mostly for reasoning, which counts towards the cap; a title is a few tokens.
          maxOutputTokens: 2048,
          effort: 'low',
        },
        AbortSignal.timeout(20_000),
      );
      usage = res.usage;
      const title = res.stopReason === 'complete' ? sanitizeTitle(res.text) : null;
      if (title) {
        await this.convRepo.update({ id: params.conversationId, organizationId: params.orgId }, { title });
        const inputTokens = res.usage.inputTokens;
        const outputTokens = res.usage.outputTokens;
        let costUsd: string;
        if (this.cost.isKnownModel(params.modelId)) {
          costUsd = this.cost.calculate({ modelId: params.modelId, inputTokens, outputTokens, cacheCreationTokens: 0, cacheReadTokens: 0 }).costUsd;
        } else {
          recordPricingMiss(this.logger, 'assist_title', params.modelId);
          costUsd = '0.000000';
        }
        this.events.emit(ASSIST_EVENTS.CONVERSATION_TITLED, { conversationId: params.conversationId, organizationId: params.orgId, title, inputTokens, outputTokens, costUsd, modelId: params.modelId });
        params.sink.emit({ type: 'conversation-title', messageId: '', conversationId: params.conversationId, title });
      }
    } catch (e) {
      if (e instanceof LlmResponseError) usage = e.usage;
      this.logger.warn(`title generation failed conversation=${params.conversationId}: ${(e as Error).message}`);
    }
    if (usage) await this.meterTitleSpend(params, usage);
  }

  /**
   * Meter the title call on token-svc.
   *
   * Its own idempotency key rather than folding into the turn's: the title call
   * runs CONCURRENTLY with the turn on a separate provider request, so it
   * belongs to no assistant message row. The conversation id keys it instead —
   * titling fires once per conversation, so that is exactly one key per unit of
   * work and a second attempt on the same conversation cannot double-charge.
   *
   * Titling is decorative and billing is not allowed to break it, so this
   * swallows everything. `recordAssistUsage` already promises never to throw;
   * this guard exists so a regression in THAT promise degrades to an unbilled
   * title instead of an untitled conversation.
   */
  private async meterTitleSpend(params: { provider: AssistProviderENUM; modelId: string; source: 'user' | 'org' | 'platform'; orgId: string; conversationId: string }, usage: LlmUsage): Promise<void> {
    // A provider that reported nothing has nothing to bill; posting a zero-token
    // event would only add noise to the org's ledger.
    if (usage.inputTokens + usage.outputTokens + usage.cacheCreationTokens + usage.cacheReadTokens === 0) return;
    try {
      await this.usageRecorder.recordAssistUsage({
        organizationId: params.orgId,
        eventName: 'assist_title',
        idempotencyKey: assistTitleUsageKey(params.conversationId),
        source: params.source,
        provider: params.provider,
        modelId: params.modelId,
        usage: {
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          cacheReadTokens: usage.cacheReadTokens,
        },
        occurredAt: new Date(),
        metadata: { conversationId: params.conversationId },
      });
    } catch (e) {
      this.logger.warn(`title usage metering threw for conversation=${params.conversationId}: ${(e as Error).message} — the title stands, the spend is unbilled`);
    }
  }
}
