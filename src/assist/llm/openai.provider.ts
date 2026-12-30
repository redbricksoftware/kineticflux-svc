import { Logger } from '@nestjs/common';
import type OpenAI from 'openai';
import { LlmResponseError, readStopReason, systemText, type LlmProvider, type LlmTurnRequest, type LlmCompleteRequest, type LlmCompleteResult, type LlmStopReason, type LlmStreamEvent, type LlmToolCall } from './types.js';
import { openaiResponsesUsage } from './usage.js';
import { toResponsesInput, toResponsesTools } from './openai-serialize.js';
import { pairToolCalls } from './tool-pairing.js';

type ResponsesUsage = Parameters<typeof openaiResponsesUsage>[0];

interface OutputItem {
  type: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  content?: Array<{ type: string }>;
}

interface FinalResponse {
  status?: string;
  usage?: ResponsesUsage;
  output?: OutputItem[];
  output_text?: string;
  error?: { message?: string } | null;
  incomplete_details?: { reason?: string } | null;
}

/**
 * OpenAI adapter — wraps the `openai` SDK **Responses API** behind the neutral
 * {@link LlmProvider} contract. Used statelessly (`store: false`, full neutral
 * history replayed each turn — Assist owns conversation state). Reasoning items
 * come back with `encrypted_content` and are replayed within the turn only. The
 * system prompt maps to `instructions`; OpenAI caches implicitly, so the
 * `cacheable` hint is ignored. Temperature is omitted: reasoning models reject it.
 */
// The SDK clears its timeout once response headers arrive, so on a stream this bounds
// only the wait for the stream to OPEN (SVC-PERF-013). A stalled stream is the caller's
// idle watchdog, total time its turn budget.
const OPENAI_STREAM_OPEN_TIMEOUT_MS = 90_000;
// SVC-PERF-014: bounds the single-shot complete() calls. Reasoning happens inside it, so
// it is an outer bound; callers that need an answer sooner pass a shorter signal.
const OPENAI_COMPLETE_TIMEOUT_MS = 120_000;

/** Why a response that reached `completed` or `incomplete` ended. An unknown reason fails. */
function toStopReason(incompleteReason: string | undefined, output: OutputItem[]): LlmStopReason {
  if (incompleteReason === 'max_output_tokens' || incompleteReason === 'max_tokens') return 'max_tokens';
  if (incompleteReason === 'content_filter') return 'refusal';
  if (incompleteReason) throw new Error(`OpenAI Responses incomplete: ${incompleteReason}`);
  return output.some((item) => item.type === 'message' && item.content?.some((part) => part.type === 'refusal')) ? 'refusal' : 'complete';
}

export class OpenAiProvider implements LlmProvider {
  private readonly logger = new Logger(OpenAiProvider.name);

  constructor(private readonly client: OpenAI) {}

  async *streamTurn(req: LlmTurnRequest, signal: AbortSignal): AsyncIterable<LlmStreamEvent> {
    const stream = await this.client.responses.create(
      {
        model: req.modelId,
        instructions: systemText(req.system),
        input: toResponsesInput(pairToolCalls(req.messages)) as never,
        tools: toResponsesTools(req.tools) as never,
        max_output_tokens: req.maxOutputTokens,
        reasoning: { effort: req.effort },
        store: false,
        stream: true,
      },
      { signal, timeout: OPENAI_STREAM_OPEN_TIMEOUT_MS },
    );

    // Every output item in order, as the vendor finished it. A function_call's
    // `done` item carries its whole argument JSON.
    const output: OutputItem[] = [];
    let final: { incompleteReason: string | undefined } | null = null;

    for await (const ev of stream as AsyncIterable<{ type: string; [k: string]: unknown }>) {
      if (ev.type === 'response.output_text.delta') {
        yield { type: 'text-delta', text: (ev as unknown as { delta: string }).delta };
      } else if (ev.type === 'response.output_item.done') {
        output.push(ev.item as OutputItem);
        yield { type: 'activity' };
      } else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') {
        // SVC-BUG-036: an incomplete Response STILL carries usage. Meter it, and
        // let the stop reason tell the caller what to do with the partial text.
        const resp = ev.response as FinalResponse | undefined;
        yield { type: 'usage', usage: openaiResponsesUsage(resp?.usage) };
        final = { incompleteReason: ev.type === 'response.incomplete' ? (resp?.incomplete_details?.reason ?? 'unknown') : undefined };
      } else if (ev.type === 'response.failed') {
        // SVC-BUG-036: record whatever usage the failed Response carries before surfacing the
        // error, so tokens actually consumed on a failed turn are still metered.
        const resp = ev.response as FinalResponse | undefined;
        if (resp?.usage) yield { type: 'usage', usage: openaiResponsesUsage(resp.usage) };
        throw new Error(`OpenAI Responses stream response.failed: ${resp?.error?.message ?? 'unknown'}`);
      } else {
        yield { type: 'activity' };
      }
    }

    // A dropped connection can end the iterator quietly, with output missing. OpenAI
    // reports usage only on the final event, so for such a response there is none.
    if (!final) throw new Error('OpenAI Responses stream ended without a final event');
    const reason = toStopReason(final.incompleteReason, output);
    if (reason !== 'complete') {
      yield { type: 'stop', reason };
      return;
    }
    for (const call of this.toolCallsOf(output)) yield { type: 'tool-call', ...call };
    yield { type: 'stop', reason, ...(output.length > 0 ? { replay: { vendor: 'openai' as const, items: output } } : {}) };
  }

  async complete(req: LlmCompleteRequest, signal: AbortSignal): Promise<LlmCompleteResult> {
    const res = await this.client.responses.create(
      {
        model: req.modelId,
        ...(req.system ? { instructions: systemText(req.system) } : {}),
        input: toResponsesInput(pairToolCalls(req.messages)) as never,
        max_output_tokens: req.maxOutputTokens,
        reasoning: { effort: req.effort },
        store: false,
        ...(req.tools?.length ? { tools: toResponsesTools(req.tools) as never } : {}),
        // Responses API forces at least one function_call via "required" (there is
        // no per-tool "any" — a single-tool `tools` array makes them equivalent).
        // Left unset for every other complete() caller (auto, SDK default).
        ...(req.forceToolUse === 'ANY' ? { tool_choice: 'required' } : {}),
      },
      // SVC-PERF-014: bound the single-shot completion (compaction/titles/quotes) — the SDK
      // default is ~10 min. Any caller-supplied signal still aborts independently.
      { signal, timeout: OPENAI_COMPLETE_TIMEOUT_MS },
    );
    const r = res as unknown as FinalResponse;
    const spent = openaiResponsesUsage(r.usage);
    if (r.status === 'failed') throw new LlmResponseError(`OpenAI Responses failed: ${r.error?.message ?? 'unknown'}`, spent);
    const output = r.output ?? [];
    const stopReason = readStopReason(spent, () => toStopReason(r.status === 'incomplete' ? (r.incomplete_details?.reason ?? 'unknown') : undefined, output));
    return { text: r.output_text ?? '', usage: spent, stopReason, toolCalls: stopReason === 'complete' ? this.toolCallsOf(output) : [] };
  }

  private toolCallsOf(output: OutputItem[]): LlmToolCall[] {
    return output.filter((o) => o.type === 'function_call').map((o) => ({ id: o.call_id ?? o.id ?? '', name: o.name ?? '', input: this.parseArgs(o.arguments ?? '', o.name ?? '') }));
  }

  private parseArgs(s: string, name: string): unknown {
    if (!s) return {};
    try {
      return JSON.parse(s);
    } catch {
      // SVC-XUX-006: log length ONLY, never a content prefix, which the message of `JSON.parse` quotes (LLM-controlled args
      // may echo a credential; KFLogger does not scrub message strings).
      this.logger.warn(`function_call_arguments parse failed for ${name}; rawLen=${s.length}`);
      return {};
    }
  }
}
