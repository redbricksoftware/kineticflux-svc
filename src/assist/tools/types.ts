// svc/src/assist/tools/types.ts
import { ZodObject, ZodType } from 'zod';
import { AssistStreamEvent, AssistToolNameENUM, FlowEdge, FlowNode, PermissionENUM } from '@kineticflux/shared-dto';
import type { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import type { RunsQueryService } from '../../runs/services/runsQuery.service.js';
import type { RunsRerunService } from '../../runs/services/runsRerun.service.js';
import type { RunsCancelService } from '../../runs/services/runsCancel.service.js';
import type { RunInspectorService } from '../../runs/services/runInspector.service.js';
import type { AssistAutonomyCaps } from '../services/assist-autonomy-caps.js';

export interface AssistToolDeferredResult {
  __deferred: true;
  callId: string;
  reason: 'awaiting-form-submission';
}

export function isDeferredResult(x: unknown): x is AssistToolDeferredResult {
  return typeof x === 'object' && x !== null && (x as AssistToolDeferredResult).__deferred === true;
}

export type AssistSurface = 'flow' | 'org' | 'popover';

export interface AssistToolWorkingFlowData {
  nodes: FlowNode[];
  edges: FlowEdge[];
  viewport?: { x: number; y: number; zoom: number };
}

export interface AssistToolContext {
  organizationId: string;
  actorUserId: string;
  flowId?: string;
  conversationId: string;
  /** Persisted assistant message id for SSE events that reference the message. */
  messageId: string;
  /**
   * Mutable in-memory copy of THIS conversation's Flow.data (the flow identified by
   * `flowId`/`organizationId` above). Mutation tools update it in place; it is persisted
   * to the draft on `done`. INVARIANT: a tool must only mutate this graph — it must never
   * replace it with, or splice in, nodes/edges sourced from a different flow or org.
   * `publish_flow` flushes-then-publishes this graph trusting that invariant; violating it
   * would publish a foreign graph to the conversation's flow (security review, O2/O3).
   * Absent on the org surface, which is not flow-scoped.
   */
  workingFlowData?: AssistToolWorkingFlowData;
  /**
   * Saves `workingFlowData` to the draft if it has changed, or in any case with `always`, and sends new
   * trigger secrets to the person. For a tool that runs or publishes the saved draft: it throws when a
   * person changed the flow meanwhile, also if nothing of this turn is lost. Gives the version that is saved
   * now, null if the flow has none: see `withSavedFlow`. FLOW surface only.
   */
  saveWorkingFlow?(options?: { always: boolean }): Promise<string | null>;
  /**
   * Whether the person may use the value of the secret with this name for a connection: with SECRET_MANAGE, or when
   * they typed it into a form of this conversation. The same as over HTTP. Absent: none.
   */
  maySendSecret?(variableName: string): Promise<boolean>;
  /** The version that a person said yes to, for a tool with `confirmsVersionOf`. */
  confirmedVersionId?: string;
  emit(event: AssistStreamEvent): void;
  /** Aborted when the user has stopped the turn. For a tool that only waits: one that writes always finishes. */
  signal?: AbortSignal;
  services: AssistToolServices;
  /**
   * The org-RESOLVED autonomy caps for this turn (LOW-3): the per-org
   * AssistOrgConfig overrides clamped onto the platform defaults. Tools that
   * surface a cap to the user (e.g. the begin_autonomous_fix consent card) read
   * this so the number matches what the loop will actually enforce — not the
   * platform default. Optional only so lightweight test ctx builders need not
   * set it; the real buildToolContext always populates it.
   */
  autonomyCaps?: AssistAutonomyCaps;
}

// Forward-declared via `unknown` to keep the registry decoupled from concrete service classes.
// AssistService injects the actual instances at dispatch time.
export interface AssistToolServices {
  components: unknown;
  flows: unknown;
  templates: unknown;
  secretRefs: unknown;
  componentAiMetadata: unknown;
  /** ConnectorInstanceService — injected by AssistService; used by list/create/update/delete connector tools. */
  connectorInstances: unknown;
  /** ConnectorRegistryService — injected by AssistService; used by get_credential_schema and test_credentials. */
  connectorRegistry: unknown;
  /** RunsEnqueueService — injected by AssistService; used by run_flow tool. */
  runsEnqueue: RunsEnqueueService;
  /** RunsQueryService — injected by AssistService; used by run status tools. */
  runsQuery: RunsQueryService;
  /** RunsRerunService — injected by AssistService; used by rerun_flow tool. */
  runsRerun: RunsRerunService;
  /** RunsCancelService — injected by AssistService; used by cancel_run tool. */
  runsCancel: RunsCancelService;
  /** RunInspectorService — injected by AssistService; used by get_run_error and get_run_input tools. */
  runInspector: RunInspectorService;
}

/** The draft is published, and the published version is run. */
export interface ConfirmedVersion {
  flowId: string;
  which: 'draft' | 'published';
  /** The draft is only run, as a test (svc-016-05). */
  forTest?: boolean;
  /** The version that the card describes, when the tool has read it: the yes is for that one. */
  flowVersionId?: string | null;
}

export interface AssistToolDefinition<I = unknown, O = unknown> {
  name: AssistToolNameENUM;
  description: string;
  inputSchema: ZodType<I>;
  outputSchema?: ZodType<O>;
  /** True when the tool is safe to expose via the read-only MCP server. */
  mcpReadOnly: boolean;
  /**
   * Permission(s) the MCP caller must hold. REQUIRED whenever
   * mcpReadOnly === true. Boot-time invariant in McpToolDispatcher enforces this.
   * Canvas Assist ignores this field — RBAC for in-canvas calls is handled at the
   * REST route level by PermissionsRESTGuard on the Assist controller.
   */
  mcpPermissions?: PermissionENUM | PermissionENUM[];
  /**
   * Extra schema intersected onto `inputSchema` when invoked via MCP — typically
   * `{ organizationId: z.string().uuid() }` and optionally `{ flowId }`. Source
   * inputSchema stays untouched so canvas Assist continues sourcing org/flow
   * from AssistToolContext.
   */
  mcpExtraInputSchema?: ZodObject<Record<string, ZodType<unknown>>>;
  /** Which dispatcher surface(s) load the tool. */
  surfaces: ReadonlyArray<AssistSurface>;
  /** For a tool that not every installation has. Without it, the tool is always there. */
  isOffered?: () => boolean;
  handler(args: I, ctx: AssistToolContext): Promise<O | AssistToolDeferredResult>;
  /**
   * ALL of these must be held by the actor (requireAll). Enforced by the canvas dispatcher
   * (and the future MCP dispatcher). Distinct from `mcpReadOnly` (exposability over MCP).
   *
   * SVC-SEC-154: REQUIRED (non-optional). Every registered tool must declare its per-tool
   * RBAC. Previously optional, and the dispatcher's normalizePerms(undefined)=[] →
   * actorHolds([])=true vacuously PASSED, so a tool that omitted the field dispatched with
   * NO RBAC (tools bypass the controller PermissionsRESTGuard). A registry-invariant test
   * plus the dispatcher's fail-closed check now back this type-level requirement.
   */
  requiredPermissions: PermissionENUM | PermissionENUM[];
  /** When set, the dispatcher gates invoke behind explicit user confirmation. */
  consequence?: 'confirm';
  /** Resolve the consequence from the args and the flow (e.g. a test run is consequential only with a step that changes something). */
  consequenceFor?: (args: I, ctx: AssistToolContext) => 'confirm' | undefined | Promise<'confirm' | undefined>;
  /** What the yes is for. The tool is refused when there is another draft, or another live version, by then (svc-955-06, svc-968-04). */
  confirmsVersionOf?: (args: I, ctx: AssistToolContext) => ConfirmedVersion | undefined | Promise<ConfirmedVersion | undefined>;
  /** The connections that the card names, by id. The tool is refused when one has another target or sign-in by then (svc-016-05). */
  confirmsConnections?: (args: I, ctx: AssistToolContext) => string[] | Promise<string[]>;
  /** Human summary rendered in the confirmation card (synchronous — no I/O). */
  confirmationSummary?(args: I, ctx: AssistToolContext): { title: string; detail: string };
  /**
   * SVC-SEC-172: async variant of `confirmationSummary`. The org by-id / delete tools use
   * this to resolve the target's real NAME server-side (org-scoped) BEFORE the confirmation
   * gate, so the card shows a human-recognizable label — not just an opaque, model-supplied
   * UUID the user cannot verify (a hallucinated/injected id pointing at a different same-org
   * resource would otherwise sail through the human gate). When present it takes precedence
   * over `confirmationSummary`; the dispatcher awaits it. A tool declares one or the other.
   */
  resolveConfirmationSummary?(args: I, ctx: AssistToolContext): Promise<{ title: string; detail: string }>;
}
