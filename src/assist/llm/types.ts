import type { AssistToolNameENUM } from '@kineticflux/shared-dto';

/**
 * Vendor-neutral LLM contract for Assist. Every provider adapter (Anthropic,
 * OpenAI, Bedrock) translates these types to/from its own wire format at the
 * boundary; the Assist core (dispatch loop, compaction, titles, cost) speaks
 * only this contract. Spec: docs/superpowers/specs/2026-07-05-assist-multi-provider-llm-design.md
 */

export type LlmBlock =
  | { kind: 'text'; text: string }
  | { kind: 'tool_use'; id: string; name: string; input: unknown }
  | { kind: 'tool_result'; toolUseId: string; content: string; isError?: boolean };

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: LlmBlock[];
}

export interface LlmToolDef {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  reasoningTokens: number;
}

/**
 * Discriminated credential. `api_key` covers Anthropic/OpenAI/Ollama (a single
 * key + optional custom baseUrl); `aws` covers Bedrock (region + optional
 * explicit IAM keys or an assumed-role ARN — absent creds fall back to the
 * default AWS credential chain, i.e. IRSA / instance role in prod).
 */
export type LlmCredential =
  | { kind: 'api_key'; apiKey: string; baseUrl: string | null }
  | { kind: 'aws'; region: string; accessKeyId?: string; secretAccessKey?: string; sessionToken?: string; roleArn?: string };

export interface LlmSystem {
  text: string;
  /** Adapter hint — Anthropic sets ephemeral cache_control; others ignore it. */
  cacheable: boolean;
}

export type LlmStreamEvent =
  | { type: 'text-delta'; text: string }
  // A COMPLETE tool call. Each adapter accumulates + parses its vendor's chunked
  // tool-argument JSON internally and emits this once the call is fully assembled,
  // so the consumer (runTurn) stays vendor-neutral and never parses partial JSON.
  // Mirrors today's SSE, which emits a tool call only on content_block_stop.
  | { type: 'tool-call'; id: string; name: string; input: unknown }
  | { type: 'usage'; usage: LlmUsage }
  | { type: 'stop' };

export interface LlmTurnRequest {
  modelId: string;
  system: LlmSystem;
  messages: LlmMessage[];
  tools: LlmToolDef[];
  maxOutputTokens: number;
}

export interface LlmToolCall {
  id: string;
  name: string;
  input: unknown;
}

export interface LlmCompleteRequest {
  modelId: string;
  system?: LlmSystem;
  messages: LlmMessage[];
  maxOutputTokens: number;
  /**
   * Optional forced-tool-use structured output (mirrors eval-svc's
   * `DriverInvokeOpts.tools` + `forceToolUse`). When `tools` is set without
   * `forceToolUse`, the model may freely choose text vs. a tool call ("auto",
   * the SDK default). `forceToolUse: 'ANY'` forces at least one call from
   * `tools` — Anthropic's `tool_choice: { type: 'any' }` / OpenAI Responses'
   * `tool_choice: 'required'`. Used by the community-template LLM screen to
   * get a structured verdict instead of parsing prose JSON.
   */
  tools?: LlmToolDef[];
  forceToolUse?: 'ANY';
}

export interface LlmCompleteResult {
  text: string;
  usage: LlmUsage;
  /** Tool calls the model made, in the order emitted. Empty when no tools were requested or none were called. */
  toolCalls: LlmToolCall[];
}

/**
 * The provider abstraction. `streamTurn` drives the tool-dispatch loop (main
 * Assist turn, component-assist); `complete` serves the non-streaming callers
 * (compaction summary, org-conversation titles, pro-service quote).
 */
export interface LlmProvider {
  streamTurn(req: LlmTurnRequest, signal: AbortSignal): AsyncIterable<LlmStreamEvent>;
  complete(req: LlmCompleteRequest, signal: AbortSignal): Promise<LlmCompleteResult>;
}

export function emptyUsage(): LlmUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 };
}

export function isToolUseBlock(b: LlmBlock): b is Extract<LlmBlock, { kind: 'tool_use' }> {
  return b.kind === 'tool_use';
}

/** Tool-name domain shared across layers (accepts the enum or a raw string). */
export type LlmToolName = AssistToolNameENUM | string;
