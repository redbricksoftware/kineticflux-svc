import type { AssistToolNameENUM } from '@kineticflux/shared-dto';

/**
 * Vendor-neutral LLM contract for Assist. Every provider adapter (Anthropic,
 * OpenAI, Bedrock) translates these types to/from its own wire format at the
 * boundary; the Assist core (dispatch loop, compaction, titles, cost) speaks
 * only this contract. Spec: docs/superpowers/specs/2026-07-05-assist-multi-provider-llm-design.md
 */

export type LlmBlock = { kind: 'text'; text: string } | { kind: 'tool_use'; id: string; name: string; input: unknown } | { kind: 'tool_result'; toolUseId: string; content: string; isError?: boolean };

/**
 * One assistant message exactly as its vendor returned it, reasoning included.
 * Opaque outside the adapter that made it: only that vendor can read it, and it
 * is valid only for the rest of the turn it came from. It holds the model's
 * (encrypted) reasoning, so never persist it, log it or send it to a client.
 */
export interface LlmReplay {
  vendor: 'anthropic' | 'openai';
  items: unknown[];
}

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: LlmBlock[];
  /**
   * Set on an assistant message from earlier in the SAME turn. The adapter sends
   * it instead of `content`, because a reasoning model must get its reasoning
   * back unchanged next to the tool results. An adapter that did not make it
   * falls back to `content`. History from earlier turns carries none: its system
   * prompt, redaction and compaction differ, and vendors reject reasoning whose
   * preceding messages changed.
   */
  replay?: LlmReplay;
}

/** How hard the model works. Both vendors take these three on every model offered. */
export type LlmEffort = 'low' | 'medium' | 'high';

/**
 * Why the response ended. Only `complete` is a usable answer: for every other
 * reason the adapter reports usage but no tool calls.
 */
export type LlmStopReason = 'complete' | 'max_tokens' | 'refusal' | 'schema_enforcement_failed';

export interface LlmToolDef {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
  /**
   * Have the vendor enforce the schema. The schema must then list every property
   * as required and set `additionalProperties: false` on every object.
   */
  strict?: boolean;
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
export type LlmCredential = { kind: 'api_key'; apiKey: string; baseUrl: string | null } | { kind: 'aws'; region: string; accessKeyId?: string; secretAccessKey?: string; sessionToken?: string; roleArn?: string };

export interface LlmSystem {
  text: string;
  /**
   * What differs from turn to turn, such as the state of the canvas. It is sent after `text`,
   * so that a change here leaves the vendor's prompt cache of `text` and the tools valid (svc-011-12).
   */
  changing?: string;
  /** Adapter hint — Anthropic sets ephemeral cache_control; others ignore it. */
  cacheable: boolean;
}

/** The whole of it, for a vendor that takes one text. */
export const systemText = ({ text, changing }: LlmSystem): string => (changing ? `${text}\n\n${changing}` : text);

export type LlmStreamEvent =
  | { type: 'text-delta'; text: string }
  // The vendor is working but has nothing to show (reasoning, tool arguments in
  // flight). Lets the consumer tell a thinking model from a stalled connection.
  | { type: 'activity' }
  // A COMPLETE tool call. Each adapter accumulates + parses its vendor's chunked
  // tool-argument JSON internally, so the consumer (runTurn) stays vendor-neutral.
  // Emitted only once the response is known to have ended normally: a call from a
  // refused or cut-off response must never run.
  | { type: 'tool-call'; id: string; name: string; input: unknown }
  // Sent whenever the vendor reported usage, also when the stream then throws.
  | { type: 'usage'; usage: LlmUsage }
  | { type: 'stop'; reason: LlmStopReason; replay?: LlmReplay };

export interface LlmTurnRequest {
  modelId: string;
  system: LlmSystem;
  messages: LlmMessage[];
  tools: LlmToolDef[];
  /** Caps reasoning AND visible output together, so leave room for both. */
  maxOutputTokens: number;
  effort: LlmEffort;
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
  /** Caps reasoning AND visible output together, so leave room for both. */
  maxOutputTokens: number;
  effort: LlmEffort;
  /**
   * Optional structured output through a tool call. When `tools` is set without
   * `forceToolUse`, the model may freely choose text vs. a tool call ("auto").
   * `forceToolUse: 'ANY'` asks for at least one call from `tools`. OpenAI
   * enforces it; current Claude models reject forced tool use, so there it is a
   * request only. Say in the prompt which tool to call, and always handle an
   * empty `toolCalls`. Used by the community-template LLM screen to get a
   * structured verdict instead of parsing prose JSON.
   */
  tools?: LlmToolDef[];
  forceToolUse?: 'ANY';
}

export interface LlmCompleteResult {
  text: string;
  usage: LlmUsage;
  /** Check before using `text`: on anything but `complete` it is partial or empty. */
  stopReason: LlmStopReason;
  /** Tool calls the model made, in the order emitted. Empty when none were called or the response did not complete. */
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

/**
 * `complete` got a response it cannot use. The tokens are spent all the same, so
 * a caller meters `usage` as it would for a good answer. (`streamTurn` reports
 * usage as an event before it throws.)
 */
export class LlmResponseError extends Error {
  constructor(
    message: string,
    readonly usage: LlmUsage,
  ) {
    super(message);
    this.name = 'LlmResponseError';
  }
}

/** For `complete`: a stop reason the adapter does not know fails, and the failure carries the usage. */
export function readStopReason(usage: LlmUsage, read: () => LlmStopReason): LlmStopReason {
  try {
    return read();
  } catch (e) {
    throw new LlmResponseError((e as Error).message, usage);
  }
}

export function emptyUsage(): LlmUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 };
}

export function isToolUseBlock(b: LlmBlock): b is Extract<LlmBlock, { kind: 'tool_use' }> {
  return b.kind === 'tool_use';
}

/** Tool-name domain shared across layers (accepts the enum or a raw string). */
export type LlmToolName = AssistToolNameENUM | string;
