import { Logger } from '@nestjs/common';
import type OpenAI from 'openai';
import type { LlmProvider, LlmTurnRequest, LlmCompleteRequest, LlmCompleteResult, LlmStreamEvent } from './types.js';
import { openaiResponsesUsage } from './usage.js';
import { toResponsesInput, toResponsesTools } from './openai-serialize.js';

/**
 * OpenAI adapter — wraps the `openai` SDK **Responses API** behind the neutral
 * {@link LlmProvider} contract. Used statelessly (`store: false`, full neutral
 * history replayed each turn — Assist owns conversation state). The system prompt
 * maps to `instructions`; OpenAI caches implicitly, so the `cacheable` hint is
 * ignored. Reasoning-effort tuning is deferred to a per-model capability map
 * (Task 13); temperature is omitted so reasoning-capable models don't 400.
 */
// Wall-clock caps so a stalled OpenAI upstream (socket open, no bytes) can't pin a server
// request/connection for the OpenAI SDK's ~10-min default (which also retries).
// SVC-PERF-013: match Anthropic's 90s streamTurn cap. SVC-PERF-014: bound the single-shot
// complete() calls (compaction summary, org-conversation titles, pro-service quote) too.
const OPENAI_STREAM_TIMEOUT_MS = 90_000;
const OPENAI_COMPLETE_TIMEOUT_MS = 60_000;

export class OpenAiProvider implements LlmProvider {
  private readonly logger = new Logger(OpenAiProvider.name);

  constructor(private readonly client: OpenAI) {}

  async *streamTurn(req: LlmTurnRequest, signal: AbortSignal): AsyncIterable<LlmStreamEvent> {
    const stream = await this.client.responses.create(
      {
        model: req.modelId,
        instructions: req.system.text,
        input: toResponsesInput(req.messages) as never,
        tools: toResponsesTools(req.tools) as never,
        max_output_tokens: req.maxOutputTokens,
        store: false,
        stream: true,
      },
      { signal, timeout: OPENAI_STREAM_TIMEOUT_MS },
    );

    // Accumulate each function_call's chunked argument JSON by its output-item id;
    // emit a COMPLETE tool-call on the item's `done` event (neutral contract).
    const pending = new Map<string, { callId: string; name: string; args: string }>();

    for await (const ev of stream as AsyncIterable<{ type: string; [k: string]: unknown }>) {
      if (ev.type === 'response.output_text.delta') {
        yield { type: 'text-delta', text: (ev as unknown as { delta: string }).delta };
      } else if (ev.type === 'response.output_item.added') {
        const item = (ev as { item?: { type?: string; id?: string; call_id?: string; name?: string; arguments?: string } }).item;
        if (item?.type === 'function_call' && item.id) {
          pending.set(item.id, { callId: item.call_id ?? item.id, name: item.name ?? '', args: item.arguments ?? '' });
        }
      } else if (ev.type === 'response.function_call_arguments.delta') {
        const e = ev as unknown as { item_id: string; delta: string };
        const slot = pending.get(e.item_id);
        if (slot) slot.args += e.delta;
      } else if (ev.type === 'response.output_item.done') {
        const item = (ev as { item?: { type?: string; id?: string; call_id?: string; name?: string; arguments?: string } }).item;
        if (item?.type === 'function_call' && item.id) {
          const slot = pending.get(item.id);
          const argsStr = (slot?.args?.length ? slot.args : item.arguments) ?? '';
          const callId = slot?.callId ?? item.call_id ?? item.id;
          const name = slot?.name || item.name || '';
          yield { type: 'tool-call', id: callId, name, input: this.parseArgs(argsStr, name) };
          pending.delete(item.id);
        }
      } else if (ev.type === 'response.completed') {
        const resp = (ev as { response?: { usage?: Parameters<typeof openaiResponsesUsage>[0] } }).response;
        yield { type: 'usage', usage: openaiResponsesUsage(resp?.usage) };
      } else if (ev.type === 'response.incomplete') {
        // SVC-BUG-036: an incomplete Response (e.g. max_output_tokens) STILL carries usage
        // AND the partial text / tool-calls already yielded above. Meter the consumed tokens
        // and end the turn gracefully — like Anthropic's message_stop at the cap — instead of
        // throwing away the streamed content and letting the spend escape metering. Only a
        // non-token-cap reason (e.g. content_filter) is a genuine failure worth surfacing, and
        // even then usage is recorded first.
        const resp = (ev as { response?: { usage?: Parameters<typeof openaiResponsesUsage>[0]; incomplete_details?: { reason?: string } } }).response;
        yield { type: 'usage', usage: openaiResponsesUsage(resp?.usage) };
        const reason = resp?.incomplete_details?.reason;
        if (reason && reason !== 'max_output_tokens' && reason !== 'max_tokens') {
          throw new Error(`OpenAI Responses stream incomplete: ${reason}`);
        }
        // Token-cap truncation → graceful stop with the partial content already streamed.
      } else if (ev.type === 'response.failed') {
        // SVC-BUG-036: record whatever usage the failed Response carries before surfacing the
        // error, so tokens actually consumed on a failed turn are still metered.
        const resp = (ev as { response?: { error?: { message?: string }; usage?: Parameters<typeof openaiResponsesUsage>[0] } }).response;
        if (resp?.usage) yield { type: 'usage', usage: openaiResponsesUsage(resp.usage) };
        throw new Error(`OpenAI Responses stream response.failed: ${resp?.error?.message ?? 'unknown'}`);
      }
    }

    yield { type: 'stop' };
  }

  async complete(req: LlmCompleteRequest, signal: AbortSignal): Promise<LlmCompleteResult> {
    const res = await this.client.responses.create(
      {
        model: req.modelId,
        ...(req.system ? { instructions: req.system.text } : {}),
        input: toResponsesInput(req.messages) as never,
        max_output_tokens: req.maxOutputTokens,
        store: false,
        ...(req.tools?.length ? { tools: toResponsesTools(req.tools) as never } : {}),
        // Responses API forces at least one function_call via "required" (there is
        // no per-tool "any" — a single-tool `tools` array makes them equivalent).
        // Left unset for every existing complete() caller (auto, SDK default).
        ...(req.forceToolUse === 'ANY' ? { tool_choice: 'required' } : {}),
      },
      // SVC-PERF-014: bound the single-shot completion (compaction/titles/quotes) — the SDK
      // default is ~10 min. Any caller-supplied signal still aborts independently.
      { signal, timeout: OPENAI_COMPLETE_TIMEOUT_MS },
    );
    const r = res as { output_text?: string; usage?: Parameters<typeof openaiResponsesUsage>[0]; output?: Array<{ type: string; id?: string; call_id?: string; name?: string; arguments?: string }> };
    const toolCalls = (r.output ?? [])
      .filter((o): o is { type: string; id?: string; call_id?: string; name: string; arguments?: string } => o.type === 'function_call' && typeof o.name === 'string')
      .map((o) => ({ id: o.call_id ?? o.id ?? '', name: o.name, input: this.parseArgs(o.arguments ?? '', o.name) }));
    return { text: r.output_text ?? '', usage: openaiResponsesUsage(r.usage), toolCalls };
  }

  private parseArgs(s: string, name: string): unknown {
    if (!s) return {};
    try {
      return JSON.parse(s);
    } catch (e) {
      // SVC-XUX-006: log length ONLY, never a content prefix (LLM-controlled args
      // may echo a credential; KFLogger does not scrub message strings).
      this.logger.warn(`function_call_arguments parse failed for ${name}: ${(e as Error).message}; rawLen=${s.length}`);
      return {};
    }
  }
}
