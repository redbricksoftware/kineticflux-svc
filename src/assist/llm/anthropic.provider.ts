import { Logger } from '@nestjs/common';
import type Anthropic from '@anthropic-ai/sdk';
import type { LlmProvider, LlmTurnRequest, LlmCompleteRequest, LlmCompleteResult, LlmStreamEvent, LlmMessage, LlmToolDef } from './types.js';
import { anthropicUsage } from './usage.js';
import { mergeAdjacentUserToolResultTurns, dropOrphanedToolResults, repairOrphanedToolUses } from '../services/anthropic-message-repair.js';

type AnthropicWireMessage = { role: string; content: unknown };

// SVC-PERF-014: wall-clock cap for the non-streaming complete() path (streamTurn already
// caps at 90s). Bounds the compaction summary / title / quote calls so a hung provider can't
// hold a request for the SDK's ~10-min default.
const ANTHROPIC_COMPLETE_TIMEOUT_MS = 60_000;

/**
 * Anthropic adapter — wraps the `@anthropic-ai/sdk` Messages API behind the
 * neutral {@link LlmProvider} contract. This is the extraction of the Anthropic-
 * specific behavior that used to live inline in AssistService: the ephemeral
 * `cache_control` system block, the tool_use↔tool_result repair passes, and the
 * streaming event → {@link LlmStreamEvent} mapping. It MUST stay behavior-
 * identical — the existing Assist suite is the regression gate.
 */
export class AnthropicProvider implements LlmProvider {
  private readonly logger = new Logger(AnthropicProvider.name);

  constructor(private readonly client: Anthropic) {}

  async *streamTurn(req: LlmTurnRequest, signal: AbortSignal): AsyncIterable<LlmStreamEvent> {
    // Neutral messages → Anthropic wire, then backstop broken tool_use↔tool_result
    // pairings in both directions (same order + rationale as the old send boundary).
    const messages = repairOrphanedToolUses(dropOrphanedToolResults(mergeAdjacentUserToolResultTurns(toAnthropicWire(req.messages))));
    const system = req.system.cacheable ? [{ type: 'text', text: req.system.text, cache_control: { type: 'ephemeral' } }] : [{ type: 'text', text: req.system.text }];

    const stream = this.client.messages.stream(
      {
        model: req.modelId,
        max_tokens: req.maxOutputTokens,
        system: system as never,
        tools: toAnthropicTools(req.tools) as never,
        messages: messages as never,
      },
      // Wire the turn-level AbortController + SDK timeout, identical to the prior
      // inline call (client disconnect terminates the stream; 90s caps wall-clock).
      { signal, timeout: 90_000 },
    );

    // Tool input arrives chunked: content_block_start seeds { id, name, input:{} },
    // then input_json_delta carries partial JSON per index; we parse on
    // content_block_stop. Some fakes/streams pass the full input on start (seed) or
    // omit content_block_stop — both handled (seed fallback + end-of-stream flush).
    const pending = new Map<number, { id: string; name: string; seedInput: unknown; partialJson: string; emitted: boolean }>();

    // Usage is delivered on message_start (input + cache tokens; output_tokens is
    // a placeholder 1) and finalized on message_delta (real output_tokens, plus
    // any input/cache override). message_stop carries NO usage — the prior code
    // read ev.usage there, so it was always undefined → a zeroed usage event on
    // every streamed turn (the SSE cost meter AND svc's own token billing both
    // under-counted). Accumulate across both events and emit once, before stop.
    let usageAcc: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | undefined;

    for await (const ev of stream as AsyncIterable<{ type: string; [k: string]: unknown }>) {
      if (ev.type === 'content_block_delta' && (ev.delta as { type: string }).type === 'text_delta') {
        yield { type: 'text-delta', text: (ev.delta as { text: string }).text };
      } else if (ev.type === 'content_block_delta' && (ev.delta as { type: string }).type === 'input_json_delta') {
        const idx = (ev.index as number | undefined) ?? 0;
        const slot = pending.get(idx);
        if (slot) slot.partialJson += (ev.delta as { partial_json?: string }).partial_json ?? '';
      } else if (ev.type === 'content_block_start' && (ev.content_block as { type: string }).type === 'tool_use') {
        const tu = ev.content_block as { id: string; name: string; input: unknown };
        const idx = (ev.index as number | undefined) ?? pending.size;
        pending.set(idx, { id: tu.id, name: tu.name, seedInput: tu.input, partialJson: '', emitted: false });
      } else if (ev.type === 'content_block_stop') {
        const idx = (ev.index as number | undefined) ?? -1;
        const slot = pending.get(idx);
        if (slot && !slot.emitted) {
          slot.emitted = true;
          yield { type: 'tool-call', id: slot.id, name: slot.name, input: this.resolveInput(slot) };
        }
      } else if (ev.type === 'message_start') {
        const u = (ev.message as { usage?: typeof usageAcc } | undefined)?.usage;
        if (u) usageAcc = { ...u };
      } else if (ev.type === 'message_delta') {
        const u = ev.usage as typeof usageAcc | undefined;
        if (u) usageAcc = { ...(usageAcc ?? {}), ...u };
      } else if (ev.type === 'message_stop') {
        // Real Anthropic streams never carry usage on message_stop (it arrives on
        // message_start + message_delta, above). We still merge it if a proxy or
        // fixture surfaces it here — the provider stays liberal in what it accepts.
        const u = ev.usage as typeof usageAcc | undefined;
        if (u) usageAcc = { ...(usageAcc ?? {}), ...u };
      }
    }

    // Flush any tool_use whose content_block_stop was omitted by the stream.
    for (const slot of pending.values()) {
      if (slot.emitted) continue;
      slot.emitted = true;
      yield { type: 'tool-call', id: slot.id, name: slot.name, input: this.resolveInput(slot) };
    }

    if (usageAcc) yield { type: 'usage', usage: anthropicUsage(usageAcc) };
    yield { type: 'stop' };
  }

  async complete(req: LlmCompleteRequest, signal: AbortSignal): Promise<LlmCompleteResult> {
    const res = await this.client.messages.create(
      {
        model: req.modelId,
        max_tokens: req.maxOutputTokens,
        ...(req.system ? { system: req.system.text } : {}),
        messages: toAnthropicWire(req.messages) as never,
        ...(req.tools?.length ? { tools: toAnthropicTools(req.tools) as never } : {}),
        // Only set tool_choice when a caller explicitly asks to force a call —
        // leaving it unset preserves the SDK default ("auto") for every existing
        // complete() caller (compaction summary, org-conversation titles,
        // pro-service quote) that passes tools:undefined.
        ...(req.forceToolUse === 'ANY' ? { tool_choice: { type: 'any' } as never } : {}),
      },
      // SVC-PERF-014: bound the single-shot completion (compaction summary, org-conversation
      // titles, pro-service quote) — mirrors streamTurn's explicit cap so a hung provider can't
      // pin a request for the SDK's ~10-min default. A caller-supplied signal still aborts too.
      { signal, timeout: ANTHROPIC_COMPLETE_TIMEOUT_MS },
    );
    const content = (res as { content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }> }).content ?? [];
    const text = content
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    const toolCalls = content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id ?? '', name: b.name ?? '', input: b.input }));
    return { text, usage: anthropicUsage((res as { usage?: Parameters<typeof anthropicUsage>[0] }).usage), toolCalls };
  }

  private resolveInput(slot: { seedInput: unknown; partialJson: string; name: string }): unknown {
    if (slot.partialJson.length === 0) return slot.seedInput;
    try {
      return JSON.parse(slot.partialJson);
    } catch (e) {
      // SVC-XUX-006: log the length ONLY, never a content prefix. The accumulated
      // JSON is LLM-controlled and may echo a credential typed into the prompt, and
      // KFLogger does not scrub message strings.
      this.logger.warn(`tool_use input_json_delta parse failed for ${slot.name}: ${(e as Error).message}; rawLen=${slot.partialJson.length}`);
      return {};
    }
  }
}

/**
 * Neutral {@link LlmMessage}[] → Anthropic wire messages. A user message that is
 * purely text emits a string `content` (matches the old toAnthropicMessages
 * output, which the repair passes' array-check depends on); a user message
 * carrying tool_result blocks emits an array, preserving any sibling `text`
 * blocks alongside the `tool_result` blocks (FLOWIO-TYPES-FU (e): the
 * confirm-resume repair note rides with its tool_result in one user turn —
 * Anthropic's ContentBlockParam union allows text + tool_result together in a
 * single message; dropping the text here would silently discard the note).
 * Assistant messages emit text/tool_use block arrays.
 */
export function toAnthropicWire(messages: LlmMessage[]): AnthropicWireMessage[] {
  return messages.map((m): AnthropicWireMessage => {
    if (m.role === 'user') {
      const hasToolResult = m.content.some((b) => b.kind === 'tool_result');
      if (hasToolResult) {
        return {
          role: 'user',
          content: m.content
            .filter((b): b is Extract<typeof b, { kind: 'tool_result' } | { kind: 'text' }> => b.kind === 'tool_result' || b.kind === 'text')
            .map((b) => (b.kind === 'tool_result' ? { type: 'tool_result', tool_use_id: b.toolUseId, content: b.content, ...(b.isError === true ? { is_error: true } : {}) } : { type: 'text', text: b.text })),
        };
      }
      const text = m.content
        .filter((b): b is Extract<typeof b, { kind: 'text' }> => b.kind === 'text')
        .map((b) => b.text)
        .join('\n');
      return { role: 'user', content: text };
    }
    return {
      role: 'assistant',
      content: m.content.map((b) => {
        if (b.kind === 'text') return { type: 'text', text: b.text };
        if (b.kind === 'tool_use') return { type: 'tool_use', id: b.id, name: b.name, input: b.input };
        return { type: 'tool_result', tool_use_id: b.toolUseId, content: b.content, ...(b.isError === true ? { is_error: true } : {}) };
      }),
    };
  });
}

/** Neutral tool defs → Anthropic tools (input_schema is the JSON Schema). */
export function toAnthropicTools(tools: LlmToolDef[]): unknown[] {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parametersJsonSchema }));
}
