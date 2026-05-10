// svc/src/assist/tools/types.ts
import { ZodType } from 'zod';
import { AssistStreamEvent, AssistToolNameENUM, FlowEdge, FlowNode } from '@kineticflux/shared-dto';

export interface AssistToolDeferredResult {
  __deferred: true;
  callId: string;
  reason: 'awaiting-form-submission';
}

export function isDeferredResult(x: unknown): x is AssistToolDeferredResult {
  return typeof x === 'object' && x !== null && (x as AssistToolDeferredResult).__deferred === true;
}

export interface AssistToolWorkingFlowData {
  nodes: FlowNode[];
  edges: FlowEdge[];
  viewport?: { x: number; y: number; zoom: number };
}

export interface AssistToolContext {
  organizationId: string;
  actorUserId: string;
  flowId: string;
  conversationId: string;
  /** Persisted assistant message id for SSE events that reference the message. */
  messageId: string;
  /** Mutable in-memory copy of Flow.data; mutation tools update; persisted on `done`. */
  workingFlowData: AssistToolWorkingFlowData;
  emit(event: AssistStreamEvent): void;
  services: AssistToolServices;
}

// Forward-declared via `unknown` to keep the registry decoupled from concrete service classes.
// AssistService injects the actual instances at dispatch time.
export interface AssistToolServices {
  components: unknown;
  flows: unknown;
  templates: unknown;
  secretRefs: unknown;
  componentAiMetadata: unknown;
}

export interface AssistToolDefinition<I = unknown, O = unknown> {
  name: AssistToolNameENUM;
  description: string;
  inputSchema: ZodType<I>;
  outputSchema?: ZodType<O>;
  /** True when the tool is safe to expose via the read-only MCP server (Phase 2). */
  mcpReadOnly: boolean;
  /** Which dispatcher loads the tool. */
  surface: 'flow' | 'popover';
  handler(args: I, ctx: AssistToolContext): Promise<O | AssistToolDeferredResult>;
}
