import { Logger } from '@nestjs/common';
import type Anthropic from '@anthropic-ai/sdk';
import { LlmResponseError, readStopReason, systemText, type LlmProvider, type LlmTurnRequest, type LlmCompleteRequest, type LlmCompleteResult, type LlmStreamEvent, type LlmMessage, type LlmStopReason, type LlmToolCall, type LlmToolDef } from './types.js';
import { anthropicUsage } from './usage.js';
import { pairToolCalls } from './tool-pairing.js';

type AnthropicWireMessage = { role: string; content: unknown };

// SVC-PERF-014: wall-clock cap for the non-streaming complete() path. Bounds the
// compaction summary / title / quote / screen calls so a hung provider can't hold a
// request for the SDK's ~10-min default. Reasoning happens inside this window, so it
// is an outer bound; callers that need an answer sooner pass a shorter signal.
const ANTHROPIC_COMPLETE_TIMEOUT_MS = 120_000;

// The SDK clears its timeout once response headers arrive, so on a stream this bounds
// only the wait for the stream to OPEN. A stalled stream is the caller's idle watchdog
// (STREAM_IDLE_TIMEOUT_MS), and total time its turn budget.
const ANTHROPIC_STREAM_OPEN_TIMEOUT_MS = 90_000;

type AnthropicStreamUsage = NonNullable<Parameters<typeof anthropicUsage>[0]>;

/** `ollama` is the Anthropic wire format spoken by an Ollama server, without the Claude-only fields. */
export type AnthropicDialect = 'anthropic' | 'ollama';

/** Vendor stop reason → neutral. An unknown one fails rather than passing as a good answer. */
function toStopReason(raw: string): LlmStopReason {
  switch (raw) {
    case 'end_turn':
    case 'tool_use':
    case 'stop_sequence':
      return 'complete';
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'refusal':
      return 'refusal';
    case 'schema_enforcement_failed':
      return 'schema_enforcement_failed';
    default:
      throw new Error(`Anthropic response ended with an unexpected stop reason: ${raw}`);
  }
}

/**
 * Anthropic adapter — wraps the `@anthropic-ai/sdk` Messages API behind the
 * neutral {@link LlmProvider} contract: the ephemeral `cache_control` system
 * block, and the streaming event →
 * {@link LlmStreamEvent} mapping.
 *
 * Server-side fallbacks stay off on purpose: they answer a refused request on a
 * different model than the one svc prices.
 */
export class AnthropicProvider implements LlmProvider {
  private readonly logger = new Logger(AnthropicProvider.name);

  constructor(
    private readonly client: Anthropic,
    private readonly dialect: AnthropicDialect = 'anthropic',
  ) {}

  async *streamTurn(req: LlmTurnRequest, signal: AbortSignal): AsyncIterable<LlmStreamEvent> {
    const messages = toAnthropicWire(pairToolCalls(req.messages));
    // Each part is a cache point of its own: the first (with the tools, which come before it) for every
    // turn, the second for the calls of this one.
    const { text, changing, cacheable } = req.system;
    const system = [text, ...(changing ? [changing] : [])].map((part) => ({ type: 'text', text: part, ...(cacheable && { cache_control: { type: 'ephemeral' } }) }));

    const stream = this.client.messages.stream(
      {
        model: req.modelId,
        max_tokens: req.maxOutputTokens,
        system: system as never,
        tools: this.wireTools(req.tools) as never,
        messages: messages as never,
        ...this.effortParam(req.effort),
      },
      // Wire the turn-level AbortController through, so a client disconnect
      // terminates the vendor stream.
      { signal, timeout: ANTHROPIC_STREAM_OPEN_TIMEOUT_MS },
    );

    // The message as it will be sent back, block by block. Tool input arrives as
    // JSON fragments, parsed once the message is complete.
    const blocks = new Map<number, WireBlock>();
    const partialJson = new Map<number, string>();

    // Usage is delivered on message_start (input + cache tokens; output_tokens is
    // a placeholder 1) and finalized on message_delta (real output_tokens, plus
    // any input/cache override). message_stop carries NO usage — the prior code
    // read ev.usage there, so it was always undefined → a zeroed usage event on
    // every streamed turn (the SSE cost meter AND svc's own token billing both
    // under-counted). Accumulate across both events and emit once, before stop.
    let usageAcc: AnthropicStreamUsage | undefined;
    let rawStopReason: string | null | undefined;

    try {
      for await (const ev of stream as AsyncIterable<{ type: string; index?: number; [k: string]: unknown }>) {
        // The API always sends an index; without one, a start opens the next block and anything else belongs to the last.
        const index = ev.index ?? (ev.type === 'content_block_start' ? blocks.size : Math.max(0, blocks.size - 1));
        if (ev.type === 'content_block_delta') {
          const delta = ev.delta as { type: string; text?: string; partial_json?: string; thinking?: string; signature?: string };
          const block = blocks.get(index);
          if (delta.type === 'text_delta') {
            const text = delta.text ?? '';
            if (block) block.text = `${block.text ?? ''}${text}`;
            else blocks.set(index, { type: 'text', text });
            yield { type: 'text-delta', text };
            continue;
          }
          if (delta.type === 'input_json_delta') partialJson.set(index, (partialJson.get(index) ?? '') + (delta.partial_json ?? ''));
          else if (delta.type === 'thinking_delta' && block) block.thinking = `${block.thinking ?? ''}${delta.thinking ?? ''}`;
          else if (delta.type === 'signature_delta' && block) block.signature = delta.signature;
        } else if (ev.type === 'content_block_start') {
          blocks.set(index, { ...(ev.content_block as WireBlock) });
        } else if (ev.type === 'message_start') {
          const u = (ev.message as { usage?: AnthropicStreamUsage } | undefined)?.usage;
          if (u) usageAcc = { ...u };
        } else if (ev.type === 'message_delta') {
          const u = ev.usage as AnthropicStreamUsage | undefined;
          if (u) usageAcc = { ...(usageAcc ?? {}), ...u };
          rawStopReason = (ev.delta as { stop_reason?: string | null } | undefined)?.stop_reason ?? rawStopReason;
        } else if (ev.type === 'message_stop') {
          // Real Anthropic streams never carry usage on message_stop (it arrives on
          // message_start + message_delta, above). We still merge it if a proxy or
          // fixture surfaces it here — the provider stays liberal in what it accepts.
          const u = ev.usage as AnthropicStreamUsage | undefined;
          if (u) usageAcc = { ...(usageAcc ?? {}), ...u };
        }
        yield { type: 'activity' };
      }
    } catch (e) {
      // Aborted, stalled or dropped: what the vendor reported so far is spent.
      if (usageAcc) yield { type: 'usage', usage: anthropicUsage(usageAcc) };
      throw e;
    }

    // Before anything that can throw: a refused or cut-off response is billed too.
    if (usageAcc) yield { type: 'usage', usage: anthropicUsage(usageAcc) };
    // A dropped connection can end the iterator quietly. The message is then
    // incomplete, and so may be the arguments of its last tool call.
    if (!rawStopReason) throw new Error('Anthropic stream ended without a stop reason');
    const reason = toStopReason(rawStopReason);
    if (reason !== 'complete') {
      yield { type: 'stop', reason };
      return;
    }

    const items = [...blocks.entries()].sort(([a], [b]) => a - b).map(([index, block]) => (block.type === 'tool_use' ? { ...block, input: this.resolveInput(block, partialJson.get(index) ?? '') } : block));
    for (const call of toolCallsOf(items)) yield { type: 'tool-call', ...call };
    // The API rejects an empty text block, so one that came back empty is not sent again.
    const sendable = items.filter((b) => b.type !== 'text' || b.text);
    yield { type: 'stop', reason, ...(this.dialect === 'anthropic' && sendable.length > 0 ? { replay: { vendor: 'anthropic' as const, items: sendable } } : {}) };
  }

  async complete(req: LlmCompleteRequest, signal: AbortSignal): Promise<LlmCompleteResult> {
    const res = await this.client.messages.create(
      {
        model: req.modelId,
        max_tokens: req.maxOutputTokens,
        ...(req.system ? { system: systemText(req.system) } : {}),
        messages: toAnthropicWire(pairToolCalls(req.messages)) as never,
        ...(req.tools?.length ? { tools: this.wireTools(req.tools) as never } : {}),
        // Left unset unless a caller asks for a tool call, which preserves the
        // SDK default ("auto"). Current Claude models answer a forced call
        // (`any` / `tool`) with a 400, so they get `auto`, the prompt and the
        // strict schema do the steering, and the caller checks that a call came.
        ...(req.forceToolUse === 'ANY' ? { tool_choice: { type: this.dialect === 'ollama' ? 'any' : 'auto' } as never } : {}),
        ...this.effortParam(req.effort),
      },
      // SVC-PERF-014: bound the single-shot completion so a hung provider can't
      // pin a request for the SDK's ~10-min default. A caller-supplied signal still aborts too.
      { signal, timeout: ANTHROPIC_COMPLETE_TIMEOUT_MS },
    );
    const { content = [], stop_reason, usage } = res as unknown as { content?: WireBlock[]; stop_reason?: string | null; usage?: AnthropicStreamUsage };
    const spent = anthropicUsage(usage);
    if (!stop_reason) throw new LlmResponseError('Anthropic response has no stop reason', spent);
    const stopReason = readStopReason(spent, () => toStopReason(stop_reason));
    const text = content
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    return { text, usage: spent, stopReason, toolCalls: stopReason === 'complete' ? toolCallsOf(content) : [] };
  }

  private effortParam(effort: LlmTurnRequest['effort']): { output_config?: { effort: LlmTurnRequest['effort'] } } {
    return this.dialect === 'anthropic' ? { output_config: { effort } } : {};
  }

  private wireTools(tools: LlmToolDef[]): unknown[] {
    return toAnthropicTools(this.dialect === 'anthropic' ? tools : tools.map((t) => ({ ...t, strict: false })));
  }

  private resolveInput(block: WireBlock, partialJson: string): unknown {
    if (partialJson.length === 0) return block.input;
    try {
      return JSON.parse(partialJson);
    } catch {
      // SVC-XUX-006: log the length ONLY, never a content prefix, which the message of `JSON.parse` quotes. The accumulated
      // JSON is LLM-controlled and may echo a credential typed into the prompt, and
      // KFLogger does not scrub message strings.
      this.logger.warn(`tool_use input_json_delta parse failed for ${block.name ?? ''}; rawLen=${partialJson.length}`);
      return {};
    }
  }
}

interface WireBlock {
  type: string;
  text?: string;
  thinking?: string;
  signature?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

function toolCallsOf(content: WireBlock[]): LlmToolCall[] {
  return content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id ?? '', name: b.name ?? '', input: b.input }));
}

/**
 * Neutral {@link LlmMessage}[] → Anthropic wire messages. A user message that is
 * purely text emits a string `content`; a user message carrying tool_result
 * blocks emits an array, preserving any sibling `text`
 * blocks alongside the `tool_result` blocks (FLOWIO-TYPES-FU (e): the
 * confirm-resume repair note rides with its tool_result in one user turn —
 * Anthropic's ContentBlockParam union allows text + tool_result together in a
 * single message; dropping the text here would silently discard the note).
 * Assistant messages emit text/tool_use block arrays, or their same-turn replay
 * unchanged when this vendor produced it.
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
    if (m.replay?.vendor === 'anthropic') return { role: 'assistant', content: m.replay.items };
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
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parametersJsonSchema, ...(t.strict ? { strict: true } : {}) }));
}
