import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { LlmResponseError, type LlmProvider, type LlmUsage } from '../llm/types.js'; // the turn builds the provider
import { AssistConversation } from '../entities/assist-conversation.entity.js';
import type { AssistMessage } from '../entities/assist-message.entity.js';
import type { AssistMessageBlock } from '@kineticflux/shared-dto';
import { computeCompactionBoundary } from './compaction-boundary.js';
import { hideSecretsInValue } from '../tools/mutation/config-secrets.js';
import { REDACTION_EXEMPT_TOOL_RESULTS } from './redaction-exempt-tool-names.js';

/** Verbatim-window size at/above which a turn compacts. Below the old 40-cap so summaries stay cheap. */
export const COMPACT_TRIGGER = 30;
/** Most-recent rows kept verbatim after compaction (~8 turns of recent fidelity). */
export const KEEP_RECENT = 16;
/** Reasoning counts towards this too. The summary itself stays short because the prompt asks for it. */
const MAX_SUMMARY_TOKENS = 8192;
const SUMMARY_SYSTEM =
  'You are compacting a conversation between a user and an AI flow-builder assistant. ' +
  "Produce an updated running summary that preserves: decisions made, the user's goals and " +
  'preferences, the current intended flow state, unresolved threads, and any constraints. ' +
  'Be concise and factual. Fold the prior summary in. Output only the summary prose.';

/**
 * The summary call's spend. All four counters travel, not just input/output:
 * the caller folds this into the turn totals and those totals are what
 * token-svc bills the turn from, so a dropped cache counter is a real
 * under-report — cache reads are the bulk of a long conversation's summarizer
 * input, and cache writes carry a price premium over plain input tokens.
 *
 * `reasoningTokens` is deliberately absent: `PostAdminUsageDTO` has no field for
 * it, so there is nowhere for it to land on the wire (tracked as a residual).
 */
export interface CompactionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export interface CompactionResult {
  summary: string | null;
  verbatimMessages: AssistMessage[];
  summaryUsage: CompactionUsage;
}

const ZERO_USAGE: CompactionUsage = { inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 };
// SVC-PERF-014: the compaction summary is a best-effort call awaited INSIDE the user turn
// before the main stream. A hung provider must not stall first-token / hold a request for the
// SDK's ~10-min default, so bound it with a wall-clock signal that degrades to the prior-summary
// fallback (the catch in maybeCompact). Providers also carry an SDK timeout on complete().
const COMPACTION_SUMMARY_TIMEOUT_MS = 45_000;

function countersOf({ inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens }: LlmUsage): CompactionUsage {
  return { inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens };
}

@Injectable()
export class AssistCompactionService {
  private readonly logger = new Logger(AssistCompactionService.name);

  constructor(@InjectRepository(AssistConversation) private readonly convRepo: Repository<AssistConversation>) {}

  /**
   * Roll older turns into conv.summary when the post-pointer verbatim window crosses
   * COMPACT_TRIGGER. Returns the summary (for the system prompt), the kept verbatim
   * window (for the messages array), and the summary call's token usage (the caller
   * folds it into the turn totals). Budget gating lives in the turn (which reserves
   * before calling this). Best-effort: any failure returns the prior summary + a
   * tool-pair-safe slice and never throws.
   */
  async maybeCompact(conv: AssistConversation, allMessages: AssistMessage[], provider: LlmProvider, modelId: string, orgId: string, flowId: string): Promise<CompactionResult> {
    const window = this.verbatimWindow(allMessages, conv.summarizedThroughMessageId);
    if (window.length < COMPACT_TRIGGER) {
      return { summary: conv.summary ?? null, verbatimMessages: window, summaryUsage: ZERO_USAGE };
    }
    const { toFold, kept } = computeCompactionBoundary(window, KEEP_RECENT);
    if (toFold.length === 0) {
      return { summary: conv.summary ?? null, verbatimMessages: kept, summaryUsage: ZERO_USAGE };
    }
    let spent: CompactionUsage = ZERO_USAGE;
    try {
      const transcript = serializeForSummary(toFold);
      const { summary, usage } = await this.summarize(provider, modelId, conv.summary ?? null, transcript);
      spent = usage;
      if (!summary) {
        // Cut off, refused or empty. Leave summary and pointer alone, so the next
        // turn folds the same rows again. The tokens were spent, so report them.
        this.logger.warn(`maybeCompact got no usable summary conv=${conv.id} flow=${flowId} — prior summary + safe slice this turn`);
        return { summary: conv.summary ?? null, verbatimMessages: kept, summaryUsage: usage };
      }
      await this.convRepo.update({ id: conv.id, organizationId: orgId }, { summary, summarizedThroughMessageId: toFold[toFold.length - 1].id, summaryUpdatedAt: new Date() });
      return { summary, verbatimMessages: kept, summaryUsage: usage };
    } catch (e) {
      if (e instanceof LlmResponseError) spent = countersOf(e.usage);
      this.logger.warn(`maybeCompact failed conv=${conv.id} flow=${flowId}: ${String(e)} — prior summary + safe slice this turn`);
      return { summary: conv.summary ?? null, verbatimMessages: kept, summaryUsage: spent };
    }
  }

  /** Messages strictly after the summary pointer (or all, when no pointer / pointer not found). */
  private verbatimWindow(all: AssistMessage[], throughId: string | null): AssistMessage[] {
    if (!throughId) return all;
    const idx = all.findIndex((m) => m.id === throughId);
    return idx >= 0 ? all.slice(idx + 1) : all;
  }

  private async summarize(provider: LlmProvider, modelId: string, priorSummary: string | null, transcript: string): Promise<{ summary: string | null; usage: CompactionUsage }> {
    const userContent = `${priorSummary ? `PRIOR SUMMARY:\n${priorSummary}\n\n` : ''}CONVERSATION TO FOLD IN:\n${transcript}`;
    // SVC-PERF-014: bound this best-effort summary with a wall-clock signal so a hung
    // provider degrades to the prior-summary fallback instead of stalling the user turn
    // (the turn's own abort covers the main streaming call, not this pre-stream summary).
    const res = await provider.complete(
      {
        modelId,
        system: { text: SUMMARY_SYSTEM, cacheable: false },
        messages: [{ role: 'user', content: [{ kind: 'text', text: userContent }] }],
        maxOutputTokens: MAX_SUMMARY_TOKENS,
        effort: 'low',
      },
      AbortSignal.timeout(COMPACTION_SUMMARY_TIMEOUT_MS),
    );
    return {
      summary: res.stopReason === 'complete' ? res.text.trim() || null : null,
      usage: countersOf(res.usage),
    };
  }
}

/** Compact, role-tagged text transcript of folded rows for the summarizer. NOT full JSON. */
export function serializeForSummary(rows: AssistMessage[]): string {
  const cap = (s: string, n = 500): string => (s.length > n ? `${s.slice(0, n)}…` : s);
  const lines: string[] = [];
  for (const r of rows) {
    for (const b of r.blocks) {
      if (b.kind === 'text') {
        lines.push(`${r.role}: ${cap(b.text)}`);
      } else if (b.kind === 'tool-call') {
        // svc-04-F5: redact before serializing so any secret that slipped the
        // persist-time redactor is not sent to the summarizer model.
        lines.push(`${r.role} called ${b.toolName} ${b.callId}(${cap(JSON.stringify(hideSecretsInValue(b.args)), 200)})`);
      } else if (b.kind === 'tool-result') {
        // svc-04-F5: same defense-in-depth for tool results — except tools in
        // REDACTION_EXEMPT_TOOL_RESULTS (Round-4 Task 1, forensics finding A):
        // their result is schema METADATA by construction (field names/types/
        // labels — never live secret values) and must survive the fold
        // unredacted, or a get_credential_schema result that was persisted
        // unredacted gets re-redacted the moment the conversation compacts.
        // tool-result blocks don't carry toolName themselves, so it's resolved
        // from the sibling tool-call block sharing this block's callId.
        const callingTool = r.blocks.find((sib) => sib.kind === 'tool-call' && sib.callId === b.callId) as Extract<AssistMessageBlock, { kind: 'tool-call' }> | undefined;
        const resultForSummary = callingTool && REDACTION_EXEMPT_TOOL_RESULTS.has(callingTool.toolName) ? b.result : hideSecretsInValue(b.result);
        lines.push(`tool ${b.callId} → ${cap(JSON.stringify(resultForSummary), 200)}`);
      } else if (b.kind === 'form-submission') {
        // The question is in the arguments of the call. Secrets were taken out before this was stored.
        const { values } = b;
        const answer = '__confirmation' in values ? (values.confirmed ? 'yes' : 'no') : cap(JSON.stringify(hideSecretsInValue(values, undefined, true)));
        lines.push(`user answered ${b.callId}: ${answer}`);
      }
      // form-prompt / confirmation-required / error: skipped — not useful summary signal
    }
  }
  return lines.join('\n');
}
