import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, Logger, NotFoundException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, MoreThan, MoreThanOrEqual, Repository } from 'typeorm';
import { z } from 'zod';
import { buildLlmProvider, apiKeyCredential, METERED_LLM_MAX_RETRIES } from '../llm/provider.factory.js';
import { stopReasonError } from '../llm/stop-reason-message.js';
import { emptyUsage } from '../llm/types.js';
import { unreportedUsageOf } from '../llm/usage.js';
import type { LlmProvider, LlmMessage, LlmBlock, LlmReplay, LlmStopReason, LlmSystem, LlmToolDef, LlmTurnRequest } from '../llm/types.js';
import {
  AssistConversationDTO,
  AssistConversationKindENUM,
  AssistFormDescriptor,
  AssistFormSubmissionValues,
  AssistMessageBlock,
  AssistMessageDTO,
  AssistMessageRoleENUM,
  AssistOrgConfig,
  AssistProviderENUM,
  AssistStreamEvent,
  AssistToolNameENUM,
  FlowGraph,
  ListOrgAssistConversationsResponseDTO,
  PermissionENUM,
  StartAssistMessageDTO,
  UserPermissionEntryDTO,
  uuidv7,
  ImpersonationSession,
  User,
} from '@kineticflux/shared-dto';
import type { AssistConfirmationSubmission } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { AssistConversation } from '../entities/assist-conversation.entity.js';
import { AssistMessage } from '../entities/assist-message.entity.js';
import { ASSIST_EVENTS } from '../events/assist.events.js';
import { CostCalculatorService } from './cost-calculator.service.js';
import { CanvasSummaryService, xmlEscape } from './canvas-summary.service.js';
import { FlowTemplateContextService } from './flow-template-context.service.js';
import { AssistStreamService, SseSink } from './assist-stream.service.js';
import { offeredAssistTools } from '../tools/registry.js';
import { AssistSurface, AssistToolContext, AssistToolDefinition, AssistToolWorkingFlowData, ConfirmedVersion, isDeferredResult } from '../tools/types.js';
import { hideSecretsInGraph, hideSecretsInToolArgs, hideSecretsInValue, holdsSentinel } from '../tools/mutation/config-secrets.js';
import { hideInAnswer } from '../../shared/hideInAnswer.js';
import { redactSecretsFromText, SECRET_REDACTION_SENTINEL } from '../tools/mutation/secret-pattern-detector.js';
import { buildSystemPrompt, buildOrgSystemPrompt } from '../prompts/system-prompt.template.js';
import { AssistUserConfigService } from '../../assist-config/services/assist-user-config.service.js';
import { BudgetGate, type DegradedPosture } from '../../budget/services/budgetGate.service.js';
import { CreditHoldHeartbeat, type CreditHoldHandle } from '../../budget/services/creditHoldHeartbeat.service.js';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BUDGET_CHECK_UNAVAILABLE_CODE, BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import { UserService } from '../../auth/services/user.service.js';
import { evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { getImpersonationContext } from '../../platform/helpers/impersonationContext.als.js';
import { RunsEnqueueService } from '../../runs/services/runsEnqueue.service.js';
import { RunsQueryService } from '../../runs/services/runsQuery.service.js';
import { RunsRerunService } from '../../runs/services/runsRerun.service.js';
import { RunsCancelService } from '../../runs/services/runsCancel.service.js';
import { RunInspectorService } from '../../runs/services/runInspector.service.js';
import { resolveAutonomyCaps, assessSelfDrivenRuns, isOverAutonomyCap, reachedLimit, isAutonomousFixConsentActive, isSafeAutoApplyFix, type AssistAutonomyOverrides, type AssistAutonomyCaps } from './assist-autonomy-caps.js';
import { MUTATION_TOOL_NAMES } from './mutation-tool-names.js';
import { REDACTION_EXEMPT_TOOL_RESULTS } from './redaction-exempt-tool-names.js';
import { hasEntered } from './entered-here.js';
import {
  changesMissing,
  connectionChangedSinceQuestion,
  FLOW_CHANGED_MEANWHILE_CODE,
  flowChangedMeanwhile,
  flowChangedSinceQuestion,
  flowNotSeen,
  isFlowChangedMeanwhile,
  isSameFlow,
  isStaleVersion,
  noteForModel,
  takePositions,
} from './flow-changed-meanwhile.js';
import { stableGraphHash } from './stable-graph-hash.js';
import { fixRebindsConnectorInstance, fixTargetsSecretField } from '../tools/mutation/apply-set-field.js';
import { AssistTurnLock, type TurnLease, TURN_TAKEN_OVER_CODE, TURN_TAKEN_OVER_MESSAGE } from './assist-turn-lock.service.js';
import { AssistUndoService } from './assist-undo.service.js';
import { AssistCompactionService } from './assist-compaction.service.js';
import { AssistUsageRecorder } from '../usage/assistUsageRecorder.service.js';
import { assistTurnUsageKey } from '../usage/assistUsageIdempotencyKey.js';
import { OrgConversationTitleService } from './org-conversation-title.service.js';
import { recordPricingMiss } from '../../cost/pricingMiss.js';
// Message-repair passes (tool_use<->tool_result pairing) moved into AnthropicProvider.
import type { TriggerSecretReveal } from '../../flows/services/flow.service.js';
// Value import (not type-only): flowInterface.util is a leaf helper — node:crypto +
// @nestjs/common + shared-dto — so this adds no cycle back into the assist module.
import { FLOW_IO_TYPE_VOCABULARY_HINT } from '../../flows/services/flowInterface.util.js';
import { posIntEnv } from '../../shared/config/posIntEnv.js';

/**
 * Normalize the optional `requiredPermissions` field on a tool definition
 * into a plain array (empty array means "no permissions required").
 */
function normalizePerms(p?: PermissionENUM | PermissionENUM[]): PermissionENUM[] {
  return p == null ? [] : Array.isArray(p) ? p : [p];
}

/**
 * Canonical FAILED-tool payload. When a tool-result block carries isError:true
 * its `result` is always this shape, so the web/model read a stable
 * machine-readable { error: { code, message } } regardless of failure site.
 */
function toToolFailure(code: string, message: string): { error: { code: string; message: string } } {
  // Scrub any secret-shaped token the message may echo (e.g. a tool handler that
  // throws `invalid token sk-ant-…` with a credential the model passed as an arg).
  // This is the single chokepoint for every failure tool-result payload —
  // persisted to the conversation DB, SSE-emitted, and replayed to Anthropic — so
  // no failure site can leak a credential. redactSecretsFromText scrubs inline
  // tokens; key-based redactSecretsDeep only catches whole-value/whole-key matches
  // and would miss a secret embedded mid-sentence in a free-text message.
  return { error: { code, message: redactSecretsFromText(message) } };
}

/**
 * svc-04-F2: returns true when `v` is a `{variableName:'KF_VAR_...'}` or
 * `{variableName:'...'}` reference object — the canonical form the frontend
 * uses when a user picks an existing secret variable for a credential field.
 * This shape is the ONLY legitimate non-string value for a secret-kind field;
 * everything else must be treated as a potential raw credential and redacted.
 */
function isVariableNameRef(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj);
  return keys.length === 1 && keys[0] === 'variableName' && typeof obj.variableName === 'string';
}

/** The person of a turn has no access any more. Nothing goes on for them. */
class AccessLostException extends ForbiddenException {
  readonly code = 'assist_access_ended';
  constructor(why: string) {
    super({ code: 'assist_access_ended', message: `Assist stopped: ${why}. Changes to the flow that were not saved yet are not kept.` });
  }
}

type ChatSurface = Exclude<AssistSurface, 'popover'>;

/** The right that the route of each chat asks for. */
const RIGHT_OF: Record<ChatSurface, [right: PermissionENUM, without: string]> = {
  flow: [PermissionENUM.FLOW_EDIT, 'you may no longer edit flows in this organization'],
  org: [PermissionENUM.FLOW_READ, 'you may no longer see the flows of this organization'],
};

/**
 * Build a concise, user-facing message from a working-flow persist failure
 * (used by persistFlowSafely). For an UnprocessableEntityException from the flow
 * graph validator ({ message, errors }) summarize the first few error codes so
 * the user sees WHY the draft couldn't save; otherwise a generic transient line.
 * Only codes/componentIds are surfaced — never input values or {variable} refs
 * (mirrors persistWorkingFlow's log-hygiene catch). FLOW_INTERFACE_INVALID_FIELD_TYPE
 * additionally carries the legal type vocabulary (a static constant, no user data)
 * so this turn's failure is self-correcting rather than a guess (FLOWIO-TYPES review).
 */
export function describeFlowPersistError(e: unknown): string {
  const { code, errors } = (e as { response?: { code?: string; errors?: Array<{ code?: string; componentId?: string }> } })?.response ?? {};
  if (code === TURN_TAKEN_OVER_CODE) return TURN_TAKEN_OVER_MESSAGE;
  if (isFlowChangedMeanwhile(e) || e instanceof AccessLostException) return e.message;
  if (Array.isArray(errors) && errors.length > 0) {
    const summary = errors
      .slice(0, 3)
      .map((er) => (er.componentId ? `${er.code ?? 'error'} (${er.componentId})` : (er.code ?? 'error')))
      .join(', ');
    const more = errors.length > 3 ? ` (+${errors.length - 3} more)` : '';
    const typeHint = errors.some((er) => er.code === 'FLOW_INTERFACE_INVALID_FIELD_TYPE') ? ` To fix: ${FLOW_IO_TYPE_VOCABULARY_HINT}.` : '';
    return `I couldn't save the flow — it isn't valid yet: ${summary}${more}.${typeHint} Your in-progress changes are kept; ask me to fix them or adjust on the canvas.`;
  }
  return "I couldn't save the flow just now (a transient error). Your latest changes may not have persisted — try again in a moment.";
}

/**
 * True when `e` is specifically the flow-graph validator's 422 (the model's own
 * graph is invalid — a missing field, bad type, dangling edge, etc.) as opposed
 * to a transient/infra failure (DB error, lock conflict, size limit). Scopes the
 * Q4 (FLOWIO-TYPES-FU) in-band repair-note behavior to failures the MODEL can
 * actually fix by calling more tools — everything else keeps today's non-fatal
 * error-block behavior via persistFlowSafely / persistEndOfTurnWithRepair's
 * fallback branch.
 */
function isFlowValidation422(e: unknown): boolean {
  return e instanceof UnprocessableEntityException;
}

/**
 * Build the transient (never persisted, never shown to the user) note fed to
 * the model when its own end-of-turn flow save fails validation. Mirrors F5's
 * SETTLE_NUDGE_TEXT shape — a "System note:" prefix the model recognizes as
 * steering, not a real user turn — and reuses describeFlowPersistError's
 * error-code summarization so the codes/componentIds surfaced to the model
 * never drift from what a user would eventually see if the repair fails.
 */
function buildFlowSaveRepairNote(e: unknown): string {
  const errors = (e as { response?: { errors?: Array<{ code?: string; componentId?: string }> } })?.response?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const summary = errors
      .slice(0, 3)
      .map((er) => (er.componentId ? `${er.code ?? 'error'} (${er.componentId})` : (er.code ?? 'error')))
      .join(', ');
    const more = errors.length > 3 ? ` (+${errors.length - 3} more)` : '';
    const typeHint = errors.some((er) => er.code === 'FLOW_INTERFACE_INVALID_FIELD_TYPE') ? ` Legal types: ${FLOW_IO_TYPE_VOCABULARY_HINT}.` : '';
    return `System note: your last change left the flow invalid, so it was NOT saved yet: ${summary}${more}.${typeHint} Fix this now (e.g. via set_field_value / add_edge / adjust the declared interface), then finish your turn as normal — the flow saves automatically once it is valid. Do not mention this note to the user.`;
  }
  return 'System note: your last change could not be saved (the flow failed validation). Review the flow and fix it, then finish your turn as normal. Do not mention this note to the user.';
}

/**
 * Output cap of one model request. It covers the reasoning as well as the text and
 * tool arguments, so it is far above what an answer needs: too small a cap ends a
 * request before it says anything. OpenAI advises reserving about 25,000.
 */
const TURN_MAX_OUTPUT_TOKENS = 25_000;

/**
 * What one response is expected to use at most, for the size of the credit hold. Not the
 * cap above: a hold of that size refuses organizations that can easily afford the turn.
 */
const HOLD_INPUT_TOKENS_PER_REQUEST = 8192;
const HOLD_OUTPUT_TOKENS_PER_REQUEST = 4096;

const MAX_DISPATCH_LOOPS = 16; // safety cap on tool-call back-and-forth per turn (16 lets an autonomous fix loop run its full run-cap; the F0 cap + token budget remain the real bounds)

/**
 * RES-SVC-15: server-side wall-clock ceiling on one Assist turn.
 *
 * `MAX_DISPATCH_LOOPS` bounds the turn in ITERATIONS, not in time, so the loop's
 * own cap permitted an Assist SSE request to hold a server socket for roughly an
 * hour. The only thing that ever ended such a turn early was the CLIENT
 * disconnecting; there was no server-initiated deadline at all.
 *
 * 10 minutes is deliberately generous — long autonomous fix loops are the whole
 * point of a 16-iteration cap, and this is a backstop against a pathological
 * turn, not a latency target. Override with `ASSIST_TURN_BUDGET_MS`; a
 * malformed value falls back to the default rather than removing the bound.
 */
export const TURN_BUDGET_MS = posIntEnv(process.env.ASSIST_TURN_BUDGET_MS, 10 * 60_000, 1_000);

/**
 * Longest gap the provider may leave between two stream events before the turn
 * gives up on it.
 *
 * TURN_BUDGET_MS bounds a turn that is making progress; it does nothing for one
 * that has stopped. A provider that stalls without closing the connection leaves
 * `for await (… provider.streamTurn(…))` suspended with no wakeup, so the
 * dispatch loop hangs, the assistant row stays a placeholder and the browser
 * sees a stream that never ends — up to the full turn budget of nothing.
 *
 * This is a GAP, not a total: it re-arms on every event, so a long turn that
 * keeps streaming is never cut. Claude sends an event about every second while it
 * reasons, but OpenAI may send none until its reasoning is done, so the gap has to
 * outlast one stretch of medium-effort reasoning. Four minutes does, and is still
 * well below the turn budget so a stall is reported as a stall.
 */
export const STREAM_IDLE_TIMEOUT_MS = posIntEnv(process.env.ASSIST_STREAM_IDLE_TIMEOUT_MS, 4 * 60_000, 1_000);

/** Error code for a stalled provider stream. Client-safe — carries no provider detail. */
export const ASSIST_STREAM_STALLED_CODE = 'assist_stream_stalled';

// F5: fired at most once per dispatch when a flow-surface turn settles on a
// prose question. Transient (never persisted) — steering only.
const SETTLE_NUDGE_TEXT =
  'System note: you ended your turn with a question. If you are asking the user for configuration values, identifiers, or credentials, do not ask in prose — call request_user_input now with typed fields (kind "secret" for credentials). If your question was not a request for values (e.g. an offer to proceed), you may finish: reply with your closing message only, without repeating your previous text.';

// Conservative on purpose (F5): trailing '?' on the last non-empty line, after
// stripping common markdown adornments. No CTA heuristics — false positives
// here would loop real user conversations (see the harness H7 over-fire saga).
export function endsInterrogative(text: string): boolean {
  try {
    const lines = text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length === 0) return false;
    const last = lines[lines.length - 1].replace(/[*_`)\s]+$/u, '');
    return last.endsWith('?');
  } catch {
    return false;
  }
}

// Conversation history length is now managed by AssistCompactionService (rolling
// summarization at the COMPACT_TRIGGER threshold) — the old hard-cap slice +
// reset-nag (HISTORY_HARD_CAP / HISTORY_SOFT_WARN_THRESHOLD) were removed in T3.

// ─── Cross-module service contracts (string-token DI to avoid circular imports)

interface FlowsServiceLike {
  getById: (orgId: string, flowId: string, options?: { fromWriter?: boolean }) => Promise<{ id: string; data: unknown; flowVersionId: string | null; basedOnTemplateId?: string | null }>;
  /** What was saved after a version, the oldest first. */
  graphsSavedSince: (orgId: string, flowId: string, sinceVersionId: string | null) => Promise<FlowGraph[]>;
  /** Persists mutated flow graph. Returns the new version and any freshly-minted trigger signing secrets. */
  updateData: (orgId: string, flowId: string, data: FlowGraph, actorUserId?: string, guard?: TurnLease['guard'], expectedVersionId?: string | null) => Promise<{ flowVersionId: string; triggerSecrets: TriggerSecretReveal[] }>;
  /** Promotes draftVersionId → publishedVersionId. Used by the publish_flow tool. */
  publish: (orgId: string, flowId: string, actorUserId: string, expectedVersionId?: string | null) => Promise<{ publishedVersionId: string; publishedVersionNumber: number; publishedAt: Date }>;
  /** What would be published, or what is live. */
  currentVersion: (orgId: string, flowId: string, which: ConfirmedVersion['which']) => Promise<{ flowVersionId: string; graph: FlowGraph } | null>;
  /** The graph of one version, null if it is gone. */
  graphOfVersion: (orgId: string, flowId: string, flowVersionId: string) => Promise<FlowGraph | null>;
}

/** The draft as this turn read it, or saved it last. */
interface SavedFlow {
  versionId: string | null;
  graph: FlowGraph;
  /** Saved by a person while the turn ran, with all that the turn had changed in it. */
  byPerson?: true;
  /** What a person saved while the turn ran, when only steps were moved in it. */
  moved?: FlowGraph;
}

/** The question, as it is stored, with the version of the flow that it is about. Older ones have none. */
type ConfirmationQuestion = Extract<AssistMessageBlock, { kind: 'confirmation-required' }> & { flowVersionId?: string | null; isAboutDraft?: boolean; connections?: string; askedAt: string };

type Written = Awaited<ReturnType<FlowsServiceLike['updateData']>> & Pick<SavedFlow, 'moved'>;
type SavedByPerson = SavedFlow & { byPerson: true };

interface TemplatesServiceLike {
  listForOrg: (orgId: string) => Promise<Array<{ id: string; name: string; aiSummary?: string | null; aiUsageNotes?: string | null }>>;
  getById: (orgId: string, templateId: string) => Promise<{ id: string; name: string; aiSummary?: string | null; aiUsageNotes?: string | null } | null>;
  applyTo: (orgId: string, templateId: string) => Promise<{ vertices: unknown[]; edges: unknown[] }>;
}

interface SecretRefsServiceLike {
  listVariableNamesForFlow: (orgId: string, flowId: string) => Promise<Array<{ variableName: string; displayName: string | null; kind: string | null }>>;
  createFromForm: (orgId: string, flowId: string, actorUserId: string, plaintext: string, displayName?: string) => Promise<{ variableName: string; secretRefId: string; valueVersion: number }>;
  idsForFlowsByName: (orgId: string, names: string[]) => Promise<Map<string, string>>;
}

interface ComponentsServiceLike {
  listManifests: () => ReadonlyArray<{ componentId: string; displayName: string; category?: string; inputs: unknown[]; outputs: unknown[]; aiSummary?: string }>;
}

interface ComponentAIMetadataServiceLike {
  resolveForComponent: (id: string) => Promise<{ aiSummary: string | null; aiSystemPromptNotes: string | null }>;
}

interface ConnectorInstanceServiceLike {
  listForOrg: (organizationId: string) => Promise<unknown[]>;
  create: (organizationId: string, dto: unknown, actorUserId: string) => Promise<unknown>;
  update: (organizationId: string, connectorInstanceId: string, dto: unknown, actorUserId: string) => Promise<unknown>;
  delete: (organizationId: string, connectorInstanceId: string, actorUserId: string) => Promise<void>;
  /** Another one when a connection gets another target or sign-in, but not when its token is renewed. */
  fingerprintOf: (organizationId: string, connectorInstanceIds: string[]) => Promise<string>;
}

interface ConnectorRegistryServiceLike {
  getSchema: (vendor: string) => unknown;
  run: (vendor: string, fields: Record<string, string>) => Promise<unknown>;
}

// Per-turn dispatch context threaded into dispatchOneTool. Bundles the closure
// state the per-tool dispatch body needs (the RBAC snapshot, ids, the mutable
// working graph, the SSE sink, the accumulating blocks array, and the loaded
// message history used by the confirmation gate). `blocks` is mutated in place.
interface DispatchContext {
  orgId: string;
  actorUserId: string;
  /** Set for the FLOW surface; undefined for the ORG surface (not flow-scoped). */
  flowId?: string;
  conversationId: string;
  assistantMessageId: string;
  /** The mutable in-memory graph for FLOW turns; undefined for ORG turns. */
  workingFlowData?: AssistToolWorkingFlowData;
  sink: SseSink;
  blocks: AssistMessageBlock[];
  /** Loaded conversation history — scanned for prior confirmation submissions. */
  history: AssistMessage[];
  /** Per-org autonomy-cap overrides for this turn (loaded once per turn). */
  autonomyOverrides: AssistAutonomyOverrides;
  /** Aborted when the client is gone (Stop, or the page was left). */
  stopped: AbortSignal;
  /** See RunTurnParams.onSaveForTool. */
  saveWorkingFlow?: AssistToolContext['saveWorkingFlow'];
  /** See RunTurnParams.onFlowShown. */
  onFlowShown?: (graph: FlowGraph) => void;
}

// Outcome of dispatching a single tool call.
//  - 'result': a tool_result is available to feed Anthropic (success, declined,
//    permission-denied, unknown-tool, output-invalid, or handler error).
//  - 'suspend': the turn must pause (a deferred form OR a confirmation-required
//    gate). The caller finalizes the assistant message and returns from the turn.
type DispatchOutcome = { kind: 'result'; content: string; isError?: boolean } | { kind: 'suspend' };

// O4 — the surface-agnostic turn core shared by the FLOW (sendUserMessage) and
// ORG (sendOrgUserMessage) entry paths. The two entries do their own surface
// setup (flow load + working graph for FLOW; nothing for ORG) then hand a fully
// resolved turn to runTurn, which owns the budget reserve, compaction, system-
// prompt build, the confirmation-resume pre-step, the dispatch loop, streaming,
// finalize/cost, and the budget release. Flow-only persistence (working-graph
// writes + undo snapshot) is threaded back as optional callbacks so the FLOW
// path stays byte-identical and the ORG path simply omits them.
interface RunTurnParams {
  surface: ChatSurface;
  conv: AssistConversation;
  assistantMsg: AssistMessage;
  /** Accumulating assistant blocks (mutated in place; finalized at the end). */
  blocks: AssistMessageBlock[];
  /** Uncompacted message history (runTurn runs maybeCompact internally). */
  allMsgs: AssistMessage[];
  provider: LlmProvider;
  resolved: { provider: AssistProviderENUM; modelId: string; apiKey: string; baseUrl: string | null; source: 'user' | 'org' | 'platform' };
  body: StartAssistMessageDTO;
  sink: SseSink;
  abortCtrl: AbortController;
  autonomyOverrides: AssistAutonomyOverrides;
  /** From openTurn; taken already when the turn answers a form or confirmation. */
  holds: TurnSpendHolds;
  orgId: string;
  actorUserId: string;
  /** FLOW only — the conversation's flow id. Undefined for ORG. */
  flowId?: string;
  /** FLOW only — the mutable in-memory graph. Undefined for ORG. */
  workingFlowData?: AssistToolWorkingFlowData;
  /** Builds the surface's system prompt once the rolling summary is known. */
  buildSystemPromptFor: (priorSummary: string | undefined) => Pick<LlmSystem, 'text' | 'changing'>;
  /** FLOW only — persist a confirmed mutation tool's graph in the resume pre-step. */
  onConfirmResumePersist?: (suspended: { id: string; name: string; input: unknown }) => Promise<void>;
  /** FLOW only — persist the working graph before a form-prompt/confirmation suspend. */
  onSuspendPersist?: () => Promise<void>;
  /** FLOW only — save the working graph before a tool that runs the draft. */
  onSaveForTool?: AssistToolContext['saveWorkingFlow'];
  /** FLOW only — a tool changed the working graph, and the canvas got it. */
  onFlowShown?: (graph: FlowGraph) => void;
  endLease: TurnLease['end'];
  /** FLOW only — end-of-turn tail (unwired-flow lint + persist + undo snapshot). */
  onEndOfTurn?: (blocks: AssistMessageBlock[]) => Promise<void>;
}

type LlmUsageTotals = { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number };

/**
 * The pre-authorisation every turn holds while it runs, regardless of funding
 * source (bryced ruling 2026-08-06 — supersedes the 2026-08-02 BYO carve-out
 * that left both fields null on a BYO turn).
 *
 * Mutable and threaded by reference so the turn-wide `finally` sees whatever was
 * taken, no matter which branch took it or where the turn ended.
 */
interface TurnSpendHolds {
  /** Each keeps its credit hold alive past token-svc's max-hold TTL. The first is taken before the turn, the others as it spends. */
  credits: CreditHoldHandle[];
  /** What they cover together. */
  heldCents: number;
}

@Injectable()
export class AssistService {
  private readonly logger = new Logger(AssistService.name);

  // SVC-PERF-006: buildAnthropicToolsManifest's result depends only on
  // `surface` and is otherwise fully static (ASSIST_TOOLS + each tool's Zod
  // schema never change at runtime) — memoize per surface for the service's
  // lifetime instead of re-running z.toJSONSchema() for every tool on every
  // dispatch-loop iteration (up to MAX_DISPATCH_LOOPS=16× per turn).
  private readonly toolsManifestCache = new Map<AssistSurface, LlmToolDef[]>();

  constructor(
    @InjectRepository(AssistConversation) private readonly convRepo: Repository<AssistConversation>,
    @InjectRepository(AssistConversation, 'read') private readonly convRepoRead: Repository<AssistConversation>,
    @InjectRepository(AssistMessage) private readonly msgRepo: Repository<AssistMessage>,
    @InjectRepository(AssistMessage, 'read') private readonly msgRepoRead: Repository<AssistMessage>,
    private readonly events: KFEventEmitterV2,
    private readonly cost: CostCalculatorService,
    private readonly canvasSummary: CanvasSummaryService,
    private readonly flowTemplateContext: FlowTemplateContextService,
    private readonly stream: AssistStreamService,
    @Inject('FlowsService') private readonly flowsService: FlowsServiceLike,
    @Inject('TemplatesService') private readonly templatesService: TemplatesServiceLike,
    @Inject('SecretRefsService') private readonly secretRefsService: SecretRefsServiceLike,
    @Inject('ComponentsService') private readonly componentsService: ComponentsServiceLike,
    @Inject('ComponentAIMetadataService') private readonly componentAiMetadataService: ComponentAIMetadataServiceLike,
    @Inject('ConnectorInstanceService') private readonly connectorInstanceService: ConnectorInstanceServiceLike,
    private readonly assistUserConfig: AssistUserConfigService,
    @Inject('ConnectorRegistryService') private readonly connectorRegistry: ConnectorRegistryServiceLike,
    private readonly budgetGate: BudgetGate,
    private readonly userService: UserService,
    private readonly runsEnqueue: RunsEnqueueService,
    private readonly runsQuery: RunsQueryService,
    private readonly runsRerun: RunsRerunService,
    private readonly runsCancel: RunsCancelService,
    private readonly runInspector: RunInspectorService,
    private readonly assistUndo: AssistUndoService,
    private readonly assistCompaction: AssistCompactionService,
    @InjectRepository(AssistOrgConfig, 'read') private readonly orgConfigRead: Repository<AssistOrgConfig>,
    private readonly orgTitle: OrgConversationTitleService,
    private readonly usageRecorder: AssistUsageRecorder,
    private readonly creditHeartbeat: CreditHoldHeartbeat,
    private readonly turnLock: AssistTurnLock,
  ) {}

  // ─── public API: greet / loadConversation / reset ────────────────────────────
  // (sendUserMessage lands in T20)

  async loadConversation(orgId: string, flowId: string, actorUserId: string): Promise<AssistConversationDTO> {
    // ASMISC-21: loadConversation intentionally does NOT call resolveOrThrow.
    // It is a read-only fetch (no LLM call), so a disabled/unconfigured org may
    // still load its prior conversation — the config guard belongs only on paths
    // that actually dispatch to the model (sendUserMessage, greet). Do not add a
    // spurious resolveOrThrow guard here.
    await this.flowsService.getById(orgId, flowId);
    let conv = await this.convRepoRead.findOne({
      where: { organizationId: orgId, flowId, archived: false },
    });
    if (!conv) conv = await this.createConversation(orgId, flowId, actorUserId);
    const msgs = await this.msgRepoRead.find({
      where: { conversationId: conv.id, organizationId: orgId },
      order: { createdAt: 'ASC' },
    });
    return this.toConversationDTO(conv, msgs);
  }

  async greet(orgId: string, flowId: string, actorUserId: string): Promise<AssistMessageDTO> {
    await this.resolveOrThrow(orgId, actorUserId);
    const conv = await this.getOrCreateActive(orgId, flowId, actorUserId);
    const existing = await this.msgRepoRead.find({
      where: {
        conversationId: conv.id,
        organizationId: orgId,
        role: AssistMessageRoleENUM.ASSISTANT,
      },
    });
    if (existing.length > 0) {
      throw new ConflictException('Assistant has already greeted in this conversation. Reset to greet again.');
    }
    // Pull the flow once so a missing/cross-org flow surfaces 404 before we
    // persist a stranded greeting message.
    await this.flowsService.getById(orgId, flowId);
    const tplCtx = await this.flowTemplateContext.buildContext(orgId, flowId, this.flowsService, this.templatesService);
    const greetingText = this.composeGreeting(tplCtx);
    const blocks: AssistMessageBlock[] = [{ kind: 'text', text: greetingText }];
    const msg = await this.msgRepo.save({
      id: uuidv7(),
      conversationId: conv.id,
      organizationId: orgId,
      role: AssistMessageRoleENUM.ASSISTANT,
      blocks,
      inputTokens: null,
      outputTokens: null,
      cacheCreationTokens: null,
      cacheReadTokens: null,
      costUsd: null,
      modelId: null,
    } as Partial<AssistMessage>);
    await this.convRepo.save({ ...conv, greeted: true } as AssistConversation);
    this.events.emit(ASSIST_EVENTS.MESSAGE_CREATED, {
      messageId: msg.id,
      conversationId: conv.id,
      role: msg.role,
      organizationId: orgId,
      actorUserId,
    });
    return this.toMessageDTO(msg);
  }

  async reset(orgId: string, flowId: string, actorUserId: string): Promise<AssistConversationDTO> {
    await this.flowsService.getById(orgId, flowId);
    // Pre-write existence check MUST use the WRITER (not read replica) here
    // because assist_conversations has a partial unique index
    // (organizationId, flowId) WHERE archived=false. Under replica lag,
    // convRepoRead.findOne would miss the active row → skip the archive →
    // createConversation's unconditional INSERT hits the unique constraint →
    // uncaught 23505 → 500. This is a constrained-insert gate; Hard Rule 1's
    // "read replica for pre-write reads" exception applies only when the read
    // does NOT gate a uniqueness-constrained INSERT.
    const active = await this.convRepo.findOne({
      where: { organizationId: orgId, flowId, archived: false },
    });
    if (active) {
      await this.convRepo.save({ ...active, archived: true } as AssistConversation);
      await this.assistUndo.clearForConversation(orgId, active.id);
      this.events.emit(ASSIST_EVENTS.CONVERSATION_RESET, {
        conversationId: active.id,
        organizationId: orgId,
        flowId,
        actorUserId,
      });
    }
    const fresh = await this.createConversation(orgId, flowId, actorUserId);
    return this.toConversationDTO(fresh, []);
  }

  // ─── O4 org surface: sendOrgUserMessage + conversation history (list/get/delete) ─

  /**
   * `updatedAtRaw` MUST be the raw `::text` cast of the column (see
   * listOrgConversations' `.addSelect`), never `Date#toISOString()` — a JS
   * Date can only hold millisecond precision (verified: `new
   * Date('...123456Z')` and `new Date('...123789Z')` collapse to the
   * identical millisecond), so round-tripping the cursor through one would
   * make it impossible to correctly resume a keyset walk when two rows share
   * a millisecond but differ in the microseconds Postgres actually stores.
   * Carrying the exact DB text keeps the cursor comparison lossless.
   */
  private encodeConversationCursor(id: string, updatedAtRaw: string): string {
    return Buffer.from(JSON.stringify({ u: updatedAtRaw, id }), 'utf8').toString('base64url');
  }

  private parseConversationCursor(cursor: string): { updatedAt: string; id: string } {
    try {
      const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { u?: unknown; id?: unknown };
      if (typeof parsed.u !== 'string' || typeof parsed.id !== 'string') throw new Error('bad shape');
      return { updatedAt: parsed.u, id: parsed.id };
    } catch {
      throw new BadRequestException('Invalid cursor.');
    }
  }

  /** History pane list: the requester's own ORG conversations, newest-activity first, keyset-paginated. */
  async listOrgConversations(orgId: string, actorUserId: string, cursor?: string, limit = 30): Promise<ListOrgAssistConversationsResponseDTO> {
    const take = Math.min(Math.max(Math.trunc(limit), 1), 100);
    const qb = this.convRepoRead
      .createQueryBuilder('c')
      // Full-precision text form of the column, carried alongside the entity
      // purely for the outgoing cursor — see encodeConversationCursor.
      .addSelect('c."updatedAt"::text', 'updatedAtRaw')
      .where('c."organizationId" = :orgId', { orgId })
      .andWhere('c."ownerUserId" = :actorUserId', { actorUserId })
      .andWhere('c.kind = :kind', { kind: AssistConversationKindENUM.ORG })
      .andWhere('c.archived = false')
      .andWhere('c."deletedAt" IS NULL')
      .orderBy('c."updatedAt"', 'DESC')
      .addOrderBy('c.id', 'DESC')
      .take(take + 1);
    if (cursor) {
      const k = this.parseConversationCursor(cursor);
      // k.updatedAt now carries the exact DB text (see encodeConversationCursor),
      // so comparing it directly against the raw column is lossless — no
      // truncation needed on either side.
      qb.andWhere('(c."updatedAt", c.id) < (:cu::timestamptz, :cid::uuid)', { cu: k.updatedAt, cid: k.id });
    }
    const { entities, raw } = await qb.getRawAndEntities<{ updatedAtRaw: string }>();
    const page = entities.slice(0, take);
    const rawPage = raw.slice(0, take);
    return {
      items: page.map((c) => ({
        id: c.id,
        title: c.title,
        updatedAt: c.updatedAt instanceof Date ? c.updatedAt.toISOString() : String(c.updatedAt),
      })),
      nextCursor: entities.length > take ? this.encodeConversationCursor(page.at(-1)!.id, rawPage.at(-1)!.updatedAtRaw) : null,
    };
  }

  /** Resume/read a specific ORG conversation. Owner-scoped; deleted/archived/foreign → 404. */
  async getOrgConversationById(orgId: string, actorUserId: string, conversationId: string): Promise<AssistConversationDTO> {
    const conv = await this.convRepoRead.findOne({
      where: { id: conversationId, organizationId: orgId, ownerUserId: actorUserId, kind: AssistConversationKindENUM.ORG, archived: false, deletedAt: IsNull() },
    });
    if (!conv) throw new NotFoundException('Conversation not found.');
    const msgs = await this.msgRepoRead.find({
      where: { conversationId: conv.id, organizationId: orgId },
      order: { createdAt: 'ASC' },
    });
    return this.toConversationDTO(conv, msgs);
  }

  /** Soft delete (history pane). Cost/audit rows survive; row never surfaces again. */
  async deleteOrgConversation(orgId: string, actorUserId: string, conversationId: string): Promise<void> {
    const conv = await this.convRepo.findOne({
      where: { id: conversationId, organizationId: orgId, ownerUserId: actorUserId, kind: AssistConversationKindENUM.ORG, archived: false, deletedAt: IsNull() },
    });
    if (!conv) throw new NotFoundException('Conversation not found.');
    await this.convRepo.update({ id: conv.id, organizationId: orgId }, { deletedAt: new Date() });
    this.events.emit(ASSIST_EVENTS.CONVERSATION_DELETED, { conversationId: conv.id, organizationId: orgId, actorUserId });
  }

  /**
   * Pre-stream existence check for the messages controller: called BEFORE any
   * SSE header is flushed so an unresolvable conversationId surfaces as a real
   * HTTP 404, not a 2xx SSE error frame. Reads the WRITER repo (not
   * convRepoRead) — deliberately the same source sendOrgUserMessage's own
   * internal check uses, so a conversation created moments ago can never be a
   * false-404 here due to read-replica lag. sendOrgUserMessage's internal
   * lookup stays in place as a second line of defense against the (vanishingly
   * rare) race where the row is deleted between this check and the stream.
   */
  async assertOrgConversationSendable(orgId: string, actorUserId: string, conversationId: string): Promise<void> {
    const conv = await this.convRepo.findOne({
      where: { id: conversationId, organizationId: orgId, ownerUserId: actorUserId, kind: AssistConversationKindENUM.ORG, archived: false, deletedAt: IsNull() },
      select: { id: true },
    });
    if (!conv) throw new NotFoundException('Conversation not found.');
  }

  /**
   * SVC-PERF-005: bounded history load for the TURN paths (sendUserMessage /
   * sendOrgUserMessage). The fetched rows here are consumed ONLY by
   * AssistCompactionService.maybeCompact, which itself only ever reads
   * messages AT/AFTER conv.summarizedThroughMessageId (verbatimWindow) —
   * everything strictly before that pointer is already folded into
   * conv.summary and is never read again for the rest of the turn. Loading
   * the full O(n) history on every single turn of a long-lived conversation
   * was therefore pure waste past the first compaction. Falls back to the
   * full history when there is no pointer yet (first COMPACT_TRIGGER turns)
   * or the pointer row can't be found (matches verbatimWindow's own
   * pointer-not-found -> all fallback) so behavior is identical to the
   * unbounded query in every case — only the amount of data loaded changes.
   *
   * NOT used by loadConversation/getOrgConversationById (the read-only
   * panel-open GETs) — those return the full transcript to the client for
   * display, which is a response-CONTRACT concern (would need real
   * pagination, coordinated with the web client), not an internal
   * compaction-input optimization.
   */
  private async loadMessagesForTurn(conv: AssistConversation, orgId: string): Promise<AssistMessage[]> {
    if (!conv.summarizedThroughMessageId) {
      return this.msgRepo.find({
        where: { conversationId: conv.id, organizationId: orgId },
        order: { createdAt: 'ASC' },
      });
    }
    const pointer = await this.msgRepo.findOne({
      where: { id: conv.summarizedThroughMessageId, conversationId: conv.id, organizationId: orgId },
      select: { createdAt: true },
    });
    if (!pointer) {
      return this.msgRepo.find({
        where: { conversationId: conv.id, organizationId: orgId },
        order: { createdAt: 'ASC' },
      });
    }
    return this.msgRepo.find({
      where: { conversationId: conv.id, organizationId: orgId, createdAt: MoreThanOrEqual(pointer.createdAt) },
      order: { createdAt: 'ASC' },
    });
  }

  /**
   * O4 — ORG analogue of sendUserMessage. Drives a single non-flow-scoped org
   * turn: it resolves the ORG conversation (no flow, no working graph), attaches
   * the 'org' tool manifest, builds the org system prompt, and shares the entire
   * dispatch/streaming/budget/compaction core via runTurn — passing NO
   * working-graph persistence callbacks.
   */
  async sendOrgUserMessage(orgId: string, actorUserId: string, body: StartAssistMessageDTO, sink: SseSink): Promise<void> {
    // Stream lifecycle (W15): abort the Anthropic stream when the SSE sink closes.
    const abortCtrl = new AbortController();
    const savedClose: () => void = sink.close;
    sink.close = (): void => {
      abortCtrl.abort();
      savedClose();
    };

    this.logger.log(`sendOrgUserMessage: orgId=${orgId} kind=${body.text ? 'text' : 'formSubmission'} textLen=${body.text?.length ?? 0}`);

    // Resolve the org's Assist config BEFORE creating/loading any conversation
    // row: resolveOrThrow is the disabled/unconfigured-org gate, and it must
    // run before the lazy-create path — otherwise a disabled/unconfigured org
    // accretes one orphan history row (fallback title, no reply) per failed
    // send attempt.
    const resolved = await this.resolveOrThrow(orgId, actorUserId);
    this.logger.log(`sendOrgUserMessage: resolved provider=${resolved.provider} model=${resolved.modelId} source=${resolved.source}`);
    const provider = await this.buildProvider(resolved);

    let conv: AssistConversation;
    let isNewConversation = false;
    if (body.conversationId) {
      conv = await this.ownOrgConversation(orgId, actorUserId, body.conversationId);
    } else {
      // Lazy create — the ONLY creation path; empty chats never hit the DB.
      // A form submission always resumes an existing conversation, so it must carry the id.
      if (!body.text) throw new BadRequestException('formSubmission requires conversationId.');
      conv = await this.createOrgConversation(orgId, actorUserId, this.fallbackTitleFromText(body.text));
      isNewConversation = true;
    }
    // First frame: lets the client claim the lazily created conversation id.
    sink.emit({ type: 'conversation-meta', messageId: '', conversationId: conv.id });
    this.logger.log(`sendOrgUserMessage: conversation=${conv.id}`);
    await this.turnLock.run(
      orgId,
      conv.id,
      abortCtrl.signal,
      () => this.endTakenOverTurn(sink),
      async (lease) => {
        // While this one waited, the turn before may have moved the summary, and the conversation may have been deleted.
        const current = isNewConversation ? conv : await this.ownOrgConversation(orgId, actorUserId, conv.id);
        await this.runOrgTurn(orgId, actorUserId, body, sink, abortCtrl, current, isNewConversation, resolved, provider, lease);
      },
    );
  }

  private async ownOrgConversation(orgId: string, actorUserId: string, id: string): Promise<AssistConversation> {
    const conv = await this.convRepo.findOne({
      where: { id, organizationId: orgId, ownerUserId: actorUserId, kind: AssistConversationKindENUM.ORG, archived: false, deletedAt: IsNull() },
    });
    if (!conv) throw new NotFoundException('Conversation not found.');
    return conv;
  }

  /**
   * What the person of a turn may do now, by the primary. During impersonation the rights of the target in the
   * organization of the session, as for a request over HTTP; the administrator stays the one who did it. (svc-1003-02)
   * Throws when over HTTP the next request would be refused: that session is over (svc-1008-02), one of the accounts
   * is closed, staff may not impersonate any more, or the person has left the organization or has lost the right that
   * the route of this chat asks for (svc-1015-09).
   */
  private async actingPermissions(surface: ChatSurface, orgId: string, actorUserId: string): Promise<UserPermissionEntryDTO[]> {
    const em = this.msgRepo.manager;
    const session = getImpersonationContext();
    const people = session ? [...new Set([actorUserId, session.adminUserId, session.effectiveUserId])] : [actorUserId];
    if ((await em.countBy(User, { userId: In(people), isAccountActive: true })) !== people.length) throw new AccessLostException('the account is closed');
    if (session) {
      const ofStaff = { sub: session.adminUserId, userPermissions: await this.userService.computeUserPermissions(session.adminUserId, em) };
      const mayImpersonate = evaluateUserPermissions(ofStaff, null, { requireAny: [PermissionENUM.PLATFORM_IMPERSONATE] });
      if (!mayImpersonate || !(await em.existsBy(ImpersonationSession, { id: session.sessionId, endedAt: IsNull(), expiresAt: MoreThan(new Date()) }))) throw new AccessLostException('the impersonation is over');
    }
    const all = await this.userService.computeUserPermissions(session?.effectiveUserId ?? actorUserId, em);
    const permissions = session ? all.filter((entry) => entry.organizationId === session.effectiveOrgId) : all;
    // An entry without an organization is one of the platform.
    if (!permissions.some(({ organizationId }) => !organizationId || organizationId === orgId)) throw new AccessLostException('you are no longer in this organization');
    const [right, without] = RIGHT_OF[surface];
    if (!this.actorHolds(permissions, orgId, [right])) throw new AccessLostException(without);
    return permissions;
  }

  /** Null while the person of the turn may go on. When it cannot be read the turn goes on: each tool and each save asks again. */
  private async lostAccess(surface: ChatSurface, orgId: string, actorUserId: string): Promise<AccessLostException | null> {
    try {
      await this.actingPermissions(surface, orgId, actorUserId);
    } catch (e) {
      if (e instanceof AccessLostException) return e;
      this.logger.warn(`could not read the rights of ${actorUserId}: ${(e as Error).message}`);
    }
    return null;
  }

  private async runOrgTurn(
    orgId: string,
    actorUserId: string,
    body: StartAssistMessageDTO,
    sink: SseSink,
    abortCtrl: AbortController,
    conv: AssistConversation,
    isNewConversation: boolean,
    resolved: Awaited<ReturnType<AssistService['resolveOrThrow']>>,
    provider: LlmProvider,
    lease: TurnLease,
  ): Promise<void> {
    const history = await this.loadMessagesForTurn(conv, orgId);
    const autonomyOverrides = await this.loadAutonomyOverrides(orgId);
    const opened = await this.openTurn('org', conv.id, orgId, actorUserId, body, resolved.modelId, sink);
    if (!opened) return;
    const { persistedUserMessage, assistantMsg, holds } = opened;
    const allMsgs = [...history, persistedUserMessage];

    // Concurrent with the turn (NOT sequential): emitDone closes the sink at the
    // end of runTurn, so a title emitted after the turn would never reach the
    // client. Starts only for a lazily-created conversation's first text turn.
    const titlePromise =
      isNewConversation && body.text ? this.orgTitle.generateAndPersist({ llm: provider, provider: resolved.provider, modelId: resolved.modelId, source: resolved.source, orgId, conversationId: conv.id, userText: body.text, sink }) : null;

    const blocks: AssistMessageBlock[] = [];

    await this.runTurn({
      surface: 'org',
      conv,
      assistantMsg,
      blocks,
      allMsgs,
      provider,
      resolved,
      body,
      sink,
      abortCtrl,
      autonomyOverrides,
      holds,
      orgId,
      actorUserId,
      endLease: lease.end,
      // No flowId, no workingFlowData, no flow-only persistence callbacks.
      buildSystemPromptFor: (priorSummary) => buildOrgSystemPrompt({ priorConversationSummary: priorSummary }),
    });

    // Bounded by the title call's own 10s internal timeout — never dangles.
    if (titlePromise) await titlePromise;
  }

  /**
   * Drive a single user-turn through Anthropic with the tool registry attached.
   * Handles two entry shapes:
   *  - body.text: a fresh user message
   *  - body.formSubmission: resume after a `request_user_input` deferral
   *
   * The dispatch loop bounces tool calls between Anthropic and the registry up
   * to MAX_DISPATCH_LOOPS times. If the model calls `request_user_input` and
   * the handler returns a deferred result, the conversation is paused: the
   * placeholder assistant message is finalized with a `form-prompt` block and
   * we exit early. The next call carrying `formSubmission` resumes the loop
   * with the form values fed back as the deferred tool's result.
   */
  async sendUserMessage(orgId: string, flowId: string, actorUserId: string, body: StartAssistMessageDTO, sink: SseSink): Promise<void> {
    // Stream lifecycle (W15): create an AbortController at turn-start and
    // abort all Anthropic streams when the SSE sink is closed (client
    // disconnect). We wrap the incoming sink so abort fires exactly once.
    const abortCtrl = new AbortController();
    // Snapshot the original close function before overwriting it. Stored as an
    // explicit `() => void` so ESLint sees a plain function, not an unbound method.
    const savedClose: () => void = sink.close;
    sink.close = (): void => {
      abortCtrl.abort();
      savedClose();
    };

    this.logger.log(`sendUserMessage: orgId=${orgId} flowId=${flowId} kind=${body.text ? 'text' : 'formSubmission'} textLen=${body.text?.length ?? 0}`);
    // By flow, not by conversation: a reset starts a new conversation on the same draft.
    await this.turnLock.run(
      orgId,
      flowId,
      abortCtrl.signal,
      () => this.endTakenOverTurn(sink),
      (lease) => this.runFlowTurn(orgId, flowId, actorUserId, body, sink, abortCtrl, lease),
    );
  }

  /** Closing the sink ends the turn as Stop does. */
  private endTakenOverTurn(sink: SseSink): void {
    sink.emit({ type: 'error', messageId: sink.answerId ?? '', code: TURN_TAKEN_OVER_CODE, message: TURN_TAKEN_OVER_MESSAGE });
    sink.close();
  }

  private async runFlowTurn(orgId: string, flowId: string, actorUserId: string, body: StartAssistMessageDTO, sink: SseSink, abortCtrl: AbortController, lease: TurnLease): Promise<void> {
    const conv = await this.getOrCreateActive(orgId, flowId, actorUserId);
    this.logger.log(`sendUserMessage: conversation=${conv.id}`);
    // From the writer: the turn before may have saved just now, and this one writes the whole graph back.
    const flow = await this.flowsService.getById(orgId, flowId, { fromWriter: true });
    const workingFlowData = JSON.parse(JSON.stringify(flow.data ?? { nodes: [], edges: [] })) as AssistToolWorkingFlowData;
    // T2: untouched pre-turn graph for the undo snapshot (mutation tools never touch this clone).
    const preTurnGraph = JSON.parse(JSON.stringify(flow.data ?? { nodes: [], edges: [] })) as FlowGraph;
    // An answer goes on with the turn that asked for it, so its undo takes back that part, too (svc-011-09).
    const undoTo = (body.formSubmission && (await this.assistUndo.graphBeforePause(orgId, conv.id, preTurnGraph))) || preTurnGraph;
    // FU-8: what this turn read or wrote last. A save is skipped when nothing changed
    // since (no throwaway flow_versions row, no spurious FLOW_MUTATED), and refused when
    // somebody else saved since (svc-947-01).
    let saved: SavedFlow = { versionId: flow.flowVersionId, graph: preTurnGraph };
    /** What the canvas has shown of this turn since then. */
    let shown: FlowGraph[] = [];
    // The flow as this turn alone made it. An undo to the graph before would take back what a person did since.
    let undoFrom = preTurnGraph;
    let isShared = false;
    /** Gives whether the turn has seen all that is saved now. */
    const save = async (into: AssistMessageBlock[], options?: { always?: boolean; toStart?: boolean }): Promise<boolean> => {
      const before = saved.graph;
      saved = await this.persistWorkingFlow(orgId, flowId, workingFlowData, actorUserId, conv.id, sink, abortCtrl.signal, assistantMsg.id, into, lease.guard, saved, shown, options?.always);
      // Neither the next save nor an undo moves them back.
      if (saved.moved) for (const graph of [workingFlowData, undoTo]) takePositions(graph, before, saved.moved);
      const isSeen = !saved.byPerson || isSameFlow(saved.graph, workingFlowData);
      isShared ||= !isSeen;
      if (!isShared) undoFrom = saved.graph;
      shown = [];
      if (!saved.byPerson) return true;
      Object.assign(workingFlowData, structuredClone(saved.graph));
      if (options?.toStart && !isSeen) throw flowNotSeen();
      return isSeen;
    };

    // Build LLM context: system prompt + the full message history.
    const tplCtx = await this.flowTemplateContext.buildContext(orgId, flowId, this.flowsService, this.templatesService);
    const tpls = await this.templatesService.listForOrg(orgId);
    // ASMISC-19: XML-escape platform-admin-editable template name/aiSummary so a
    // crafted value (e.g. an aiSummary embedding fake instructions or a closing
    // </available_templates> tag) can't break out of the delimiter block and
    // inject instructions into the system prompt. Wrapped in <available_templates>
    // in the template (mirrors flowTemplateContext / <template_context>).
    const availableTemplates = tpls.map((t) => `- ${xmlEscape(t.id)}: ${xmlEscape(t.name)}${t.aiSummary ? ` — ${xmlEscape(t.aiSummary)}` : ''}`).join('\n') || '(none)';

    const history = await this.loadMessagesForTurn(conv, orgId);

    this.logger.log(`sendUserMessage: resolving assist config for org=${orgId}`);
    const resolved = await this.resolveOrThrow(orgId, actorUserId);
    this.logger.log(`sendUserMessage: resolved provider=${resolved.provider} model=${resolved.modelId} apiKeyPresent=${Boolean(resolved.apiKey)} source=${resolved.source}`);
    const provider = await this.buildProvider(resolved);

    const autonomyOverrides = await this.loadAutonomyOverrides(orgId);

    const opened = await this.openTurn('flow', conv.id, orgId, actorUserId, body, resolved.modelId, sink);
    if (!opened) return;
    const { persistedUserMessage, assistantMsg, holds } = opened;
    const allMsgs = [...history, persistedUserMessage];
    const blocks: AssistMessageBlock[] = [];

    // Hand the resolved turn to the surface-agnostic core. The FLOW path threads
    // its working-graph persistence (confirm-resume persist, suspend persist,
    // end-of-turn persist + undo snapshot) back as callbacks that close over the
    // mutable `saved` so the FU-8 content-aware skip behaves exactly as
    // before. The ORG path passes none of these (no working graph).
    await this.runTurn({
      surface: 'flow',
      conv,
      assistantMsg,
      blocks,
      allMsgs,
      provider,
      resolved,
      body,
      sink,
      abortCtrl,
      autonomyOverrides,
      holds,
      orgId,
      actorUserId,
      flowId,
      workingFlowData,
      buildSystemPromptFor: (priorSummary) =>
        buildSystemPrompt({
          canvasSummary: this.canvasSummary.summarize(hideSecretsInGraph(workingFlowData, this.componentsService.listManifests())),
          flowTemplateContext: tplCtx,
          availableTemplates,
          priorConversationSummary: priorSummary,
        }),
      onConfirmResumePersist: async (suspended) => {
        // A confirmed mutation tool (e.g. apply_template) may have changed
        // workingFlowData; persist it so the loop's end-of-turn save and the
        // canvas reflect it. (No-op for non-mutating run tools.)
        if (MUTATION_TOOL_NAMES.has(suspended.name as AssistToolNameENUM)) {
          await save(blocks);
        }
      },
      onSuspendPersist: async () => {
        // The question is about the flow as this turn knows it: what a person changed meanwhile is not in the yes.
        const question = blocks.findLast((b): b is ConfirmationQuestion => b.kind === 'confirmation-required' && (b as ConfirmationQuestion).isAboutDraft === true);
        if (question) question.flowVersionId = saved.versionId;
        // Before a form-prompt pause, so the resumed turn re-reads any mid-turn mutations.
        try {
          const isSeen = await save(blocks);
          if (question && isSeen) question.flowVersionId = saved.versionId;
        } finally {
          if (!lease.isLost()) await this.assistUndo.captureIfChanged(orgId, flowId, conv.id, assistantMsg.id, undoTo, undoFrom, true);
        }
      },
      onSaveForTool: async (options) => {
        try {
          await save(blocks, { ...options, toStart: true });
          return saved.versionId;
        } catch (e) {
          throw new Error(describeFlowPersistError(e), { cause: e });
        }
      },
      onFlowShown: (graph) => shown.push(graph),
      endLease: lease.end,
      onEndOfTurn: async (finalBlocks) => {
        // End-of-turn lint: if this turn called add_node AND the resulting flow
        // has 2+ nodes but 0 edges, surface a user-visible warning so a partial-
        // wiring failure (model ran out of iterations on a budget burn — see
        // bugs #8, #24-B) doesn't render as silent success on the canvas. The
        // model's own text block may or may not have explained it; this block
        // makes it unambiguous to the user.
        const addedNodeThisTurn = finalBlocks.some((b) => b.kind === 'tool-call' && b.toolName === AssistToolNameENUM.ADD_NODE);
        if (addedNodeThisTurn && workingFlowData.nodes.length >= 2 && workingFlowData.edges.length === 0) {
          finalBlocks.push({
            kind: 'error',
            code: 'unwired_multi_node_flow',
            message: `Heads up: the canvas now has ${workingFlowData.nodes.length} nodes but no edges. The flow won't execute until they're connected. Re-prompt Assist to wire them, or drag connections on the canvas.`,
          });
        }

        // Loop ended without deferral. Persist mutated flow ONLY if changed
        // (FU-8), so a no-op turn
        // (pure Q&A, or a publish that didn't touch the graph) skips the write —
        // no throwaway flow_versions row, no spurious FLOW_MUTATED, draft stays at
        // parity with published.
        try {
          await save(finalBlocks);
        } finally {
          // T2: snapshot the pre-turn graph for one-click undo (no-op when the turn
          // didn't change the graph — captureIfChanged hash-compares pre vs post).
          // Also when this save fails: a test run may have saved earlier in the turn.
          if (!lease.isLost()) await this.assistUndo.captureIfChanged(orgId, flowId, conv.id, assistantMsg.id, undoTo, undoFrom);
        }
      },
    });
  }

  /**
   * O4 — the surface-agnostic turn core. Owns the budget reserve, compaction,
   * system-prompt build, the confirmation-resume pre-step, the Anthropic
   * dispatch loop, streaming, finalize/cost and the budget release. The FLOW
   * (sendUserMessage) and ORG (sendOrgUserMessage) entry methods build the
   * surface-specific context (system prompt, tool manifest surface, working
   * graph) and pass it here. Flow-only working-graph persistence is threaded in
   * as optional callbacks; the ORG surface omits them. This method is the single
   * source of truth for the dispatch loop — keep both entries calling it.
   */
  private async runTurn(params: RunTurnParams): Promise<void> {
    const {
      surface,
      conv,
      assistantMsg,
      blocks,
      provider,
      resolved,
      body,
      sink,
      abortCtrl,
      autonomyOverrides,
      holds,
      orgId,
      actorUserId,
      flowId,
      workingFlowData,
      buildSystemPromptFor,
      onConfirmResumePersist,
      onSuspendPersist,
      onSaveForTool,
      onFlowShown,
      endLease,
      onEndOfTurn,
    } = params;
    // RES-SVC-15: the signal threaded into every provider call for this turn —
    // the caller's client-disconnect controller COMPOSED with a server-side
    // wall-clock deadline, so whichever fires first ends the turn. `abortCtrl`
    // stays the authority on "was this a client disconnect?" below; a turn that
    // ends because of the budget deliberately does NOT take the silent
    // disconnect path.
    const turnSignal = AbortSignal.any([abortCtrl.signal, AbortSignal.timeout(TURN_BUDGET_MS)]);
    let allMsgs = params.allMsgs;
    let totalCacheCreationTokens = 0;
    let totalCacheReadTokens = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let notCharged: ReturnType<typeof unreportedUsageOf> = null;

    // ASMISC-2-GAP2 + R4b: release the hold on EVERY terminal path below —
    // success, form-prompt suspend, abort, error, and the budget-block early
    // return. A hold's only job is pre-authorisation: once the turn settles, the
    // spend has either been metered on token-svc (which consumes the named hold
    // inside its own recording transaction) or there was nothing to spend, so
    // the hold MUST be freed. Leaving one held until its TTL double-counts the
    // spend (reserved + charged) and causes false budget blocks for
    // high-frequency Assist users. The release call is idempotent and
    // fire-and-forget, and token-svc answers `noop` for a hold its usage
    // transaction already consumed — so releasing after a settle cannot
    // double-free.
    //
    // The reserve itself is INSIDE this try so that a throw out of compaction /
    // system-prompt build cannot strand the hold.
    try {
      if (!body.formSubmission) {
        // A refusal is a graceful in-stream exit (emit the error, persist an error
        // block + finalize so the placeholder assistant message isn't left
        // empty/orphaned — F7). The two kinds have DIFFERENT codes and copy, see
        // budgetDenialFor.
        const denial = await this.reserveTurnCredits(orgId, resolved.modelId, holds);
        if (denial) {
          this.stream.emitError(sink, assistantMsg.id, denial.code, denial.message);
          blocks.push({ kind: 'error', code: denial.code, message: denial.message });
          // Token counters are all still at their zero seed here (the turn
          // never reached the provider, and compaction has not run), so there
          // is nothing to meter.
          await this.finalizeAssistantMessage(assistantMsg.id, orgId, actorUserId, blocks, totalInputTokens, totalOutputTokens, totalCacheCreationTokens, totalCacheReadTokens, resolved.modelId, resolved.source, sink);
          return;
        }
      }

      // T3: auto-compaction — roll older turns into a rolling summary when the
      // verbatim window crosses COMPACT_TRIGGER. Best-effort: any failure returns
      // the prior summary + a safe verbatim slice and never throws (see
      // AssistCompactionService.maybeCompact). Runs AFTER the budget reserve so
      // an over-budget org never pays a summary-call cost. maybeCompact's flowId
      // arg is purely diagnostic (a log line); the ORG surface passes conv.id so
      // the log still ties to a concrete entity.
      // Not for a client that is gone: the loop below ends such a turn before its first request.
      const compaction = abortCtrl.signal.aborted ? null : await this.assistCompaction.maybeCompact(conv, allMsgs, provider, resolved.modelId, orgId, flowId ?? conv.id);
      allMsgs = compaction?.verbatimMessages ?? allMsgs;

      // Seed the token totals with the compaction summary call's usage so both
      // the finalizeAssistantMessage cost/usage event AND the token-svc usage
      // POST cover the full turn spend. The summary call is billed as part of the
      // turn rather than separately: it has no durable row of its own, so folding
      // it in keeps one idempotency key per unit of work.
      //
      // All FOUR counters, not just input/output: the summarizer sees the same
      // cached system prompt the dispatch loop does, and dropping its cache
      // counters under-reported every compacting turn's spend.
      if (compaction) {
        totalInputTokens = compaction.summaryUsage.inputTokens;
        totalOutputTokens = compaction.summaryUsage.outputTokens;
        totalCacheCreationTokens = compaction.summaryUsage.cacheCreationTokens;
        totalCacheReadTokens = compaction.summaryUsage.cacheReadTokens;
      }

      // Build the system prompt AFTER compaction so the summary is available.
      const systemPrompt = buildSystemPromptFor(compaction?.summary ?? undefined);

      // Tool dispatch loop
      let pendingMessages: LlmMessage[] = this.toNeutralMessages(allMsgs);
      // F5: one-shot per dispatch — set the first (and only) time the settle-nudge fires below.
      let settleNudgeUsed = false;
      // Q4 (FLOWIO-TYPES-FU): one-shot per dispatch — set the first (and only) time
      // the end-of-turn flow-save repair note fires below (mirrors settleNudgeUsed).
      let flowSaveRepairUsed = false;
      // Set once the natural-settle branch has finished the end-of-turn persist
      // (saved, or failed for good) — the after-loop fallback below then skips a
      // redundant second attempt. False while a repair is still under way, so a
      // turn that ends before the repair settles still gets its last attempt.
      let endOfTurnPersisted = false;

      // ─── Confirmation resume pre-step ───────────────────────────────────────
      // When this turn resumes a confirmation (formSubmission carrying
      // { __confirmation: true, confirmed }), the originally-suspended tool call
      // is re-driven HERE — BEFORE the first LLM stream — so its REAL result (on
      // confirm) reaches the model. Mechanism: the suspended tool's `tool_use` is
      // already present at the tail of `pendingMessages` (replayed from turn 1's
      // persisted `tool-call` block). We re-dispatch the SAME callId via
      // dispatchOneTool — the confirmation gate now reads `confirmed`/`declined`
      // from history (the just-persisted submission) and either invokes once or
      // short-circuits to { declined: true }. We append ONLY the matching
      // `tool_result` user turn (the `tool_use` already exists), satisfying
      // Anthropic's pairing rule with exactly one of each. The loop below then
      // streams the model with the result in hand.
      if (body.formSubmission && this.isConfirmationSubmission(body.formSubmission.values)) {
        const suspended = this.findSuspendedToolCall(allMsgs, body.formSubmission.callId);
        // SVC-BUG-164: the suspended call is reconstructed from the PERSISTED (redacted)
        // tool-call block — the original in-memory input is gone (resume is a NEW request).
        // The arguments are redacted by VALUE, and run_flow inputs / propose_flow_fix set_field
        // values can legitimately carry a high-entropy NON-secret (40-char hex, base64 blob,
        // token-shaped external id) that was replaced with the sentinel. The confirmation card
        // showed the REAL value (the user approved THAT), but replaying the sentinel would
        // silently execute a run / write a field with the literal placeholder post-approval.
        // Refuse instead: feed the model a tool_error so it re-issues the call with the value
        // intact (or via request_user_input for a genuine secret), never corrupting a confirmed
        // action. { variableName } refs are exempt from redaction, so the blessed secret path
        // is unaffected.
        if (suspended && holdsSentinel(suspended.input)) {
          const message = `The confirmed ${suspended.name} call can't be safely re-run: one of its argument values was redacted when persisted, so replaying it would apply the literal placeholder "${SECRET_REDACTION_SENTINEL}" instead of the value you approved. Re-issue the call with the value inline; if it is a secret, capture it via request_user_input and pass the { variableName } reference.`;
          const err = toToolFailure('redacted_arg_replay', message);
          blocks.push({ kind: 'tool-result', callId: suspended.id, result: err, isError: true });
          this.stream.emitToolResult(sink, assistantMsg.id, suspended.id, err, true);
          pendingMessages = [...pendingMessages, { role: 'user', content: [{ kind: 'tool_result', toolUseId: suspended.id, content: JSON.stringify(err), isError: true }] }];
        } else if (suspended) {
          const dctx: DispatchContext = {
            orgId,
            actorUserId,
            flowId,
            conversationId: conv.id,
            assistantMessageId: assistantMsg.id,
            workingFlowData,
            sink,
            blocks,
            history: allMsgs,
            autonomyOverrides,
            stopped: abortCtrl.signal,
            saveWorkingFlow: onSaveForTool,
            onFlowShown,
          };
          const outcome = await this.dispatchOneTool(suspended, dctx);
          // outcome.kind is always 'result' here: confirmationStatus is
          // confirmed/declined (never undefined) so the gate can't re-suspend.
          // (A pre-step suspend would be a contract violation; guard defensively.)
          if (outcome.kind === 'result') {
            // FLOW only: persist a confirmed mutation tool's graph (no-op / absent
            // on the ORG surface, whose operate tools touch no working graph).
            // Non-fatal: a persist failure here must not throw out of the turn
            // before the dispatch loop finalizes the assistant message.
            //
            // FLOWIO-TYPES-FU (e): a first-attempt 422 is converted into an
            // in-band repair note instead of a static error block — appended as
            // a SIBLING text block inside this SAME user turn (not a separate
            // message: the dispatch loop hasn't streamed yet this turn, so there
            // is no prior assistant turn to interleave with, and Anthropic
            // requires strict role alternation). The note rides with the
            // tool_result to the model's very next stream call. Consumes the
            // turn's shared one-shot repair budget (flowSaveRepairUsed) so a
            // later onEndOfTurn 422 this same turn falls back to the static
            // error block instead of looping again.
            const confirmRepairNote = await this.persistConfirmResumeWithRepair(onConfirmResumePersist && (() => onConfirmResumePersist(suspended)), blocks, sink, assistantMsg.id);
            if (confirmRepairNote) flowSaveRepairUsed = true;
            pendingMessages = [
              ...pendingMessages,
              {
                role: 'user',
                content: [{ kind: 'tool_result', toolUseId: suspended.id, content: outcome.content, ...(outcome.isError ? { isError: true } : {}) }, ...(confirmRepairNote ? [{ kind: 'text' as const, text: confirmRepairNote }] : [])],
              },
            ];
          }
        }
      }

      let endedEarly = false;
      for (let loop = 0; loop < MAX_DISPATCH_LOOPS; loop++) {
        // A tool can take minutes. Without access the model is not asked again, at the cost of the organization (svc-1015-09).
        const lost = (loop > 0 || body.formSubmission) && !abortCtrl.signal.aborted ? await this.lostAccess(surface, orgId, actorUserId) : null;
        if (lost) {
          this.reportPersistFailure(lost, blocks, sink, assistantMsg.id);
          endedEarly = true;
          break;
        }
        // The hold covers one response, and grows only when a turn spends more: with few
        // credits an organization can still ask. Billable work is under way, so an
        // unreachable token-svc does not end it.
        if (loop > 0 && holds.credits.length > 0 && !abortCtrl.signal.aborted) {
          try {
            await this.holdCreditsFor(orgId, resolved.modelId, holds, { inputTokens: totalInputTokens, outputTokens: totalOutputTokens, cacheCreationTokens: totalCacheCreationTokens, cacheReadTokens: totalCacheReadTokens }, 'allow');
          } catch (e) {
            const denial = this.budgetDenialFor(e);
            if (!denial) throw e;
            blocks.push({ kind: 'error', code: denial.code, message: denial.message });
            this.stream.emitError(sink, assistantMsg.id, denial.code, denial.message);
            endedEarly = true;
            break;
          }
        }
        this.logger.log(`runTurn[${surface}]: provider stream iter=${loop} pendingMessages=${pendingMessages.length}`);
        // The provider adapter owns wire serialization, tool_use/tool_result
        // pairing repair, and (Anthropic-only) the ephemeral cache_control system
        // block. runTurn passes the neutral turn request and consumes normalized
        // LlmStreamEvents. `cacheable` lets the Anthropic adapter mark the system
        // prompt for caching; Ollama and other adapters ignore it.
        const req: LlmTurnRequest = {
          modelId: resolved.modelId,
          system: { ...systemPrompt, cacheable: resolved.provider !== AssistProviderENUM.OLLAMA },
          messages: pendingMessages,
          tools: this.buildNeutralToolsManifest(surface),
          maxOutputTokens: TURN_MAX_OUTPUT_TOKENS,
          effort: 'medium',
        };

        let currentText = '';
        const toolUsesThisLoop: Array<{ id: string; name: string; input: unknown }> = [];
        let stopReason: LlmStopReason = 'complete';
        // This response as the vendor sent it, reasoning included, to hand back on
        // the next iteration. Lives only in `pendingMessages`: never in `blocks`
        // (persisted) or on the sink (sent to the browser).
        let replay: LlmReplay | undefined;
        // For a response that breaks off: how far it had come, and what the vendor said it used.
        let requestSent = false;
        let responseBegan = false;
        let reported = emptyUsage();

        // Idle-gap watchdog. `turnSignal` bounds a turn that is progressing;
        // this bounds one that has stopped. Re-armed after every event, so it
        // only ever fires on genuine silence — and composed into the signal the
        // provider gets, so aborting it actually tears the vendor stream down
        // rather than just abandoning the iterator.
        const idleCtrl = new AbortController();
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const clearIdle = (): void => {
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer);
            idleTimer = undefined;
          }
        };
        const armIdle = (): void => {
          idleTimer = setTimeout(() => idleCtrl.abort(), STREAM_IDLE_TIMEOUT_MS);
          idleTimer.unref();
        };

        try {
          // RES-SVC-15: re-check BEFORE opening the next stream. Both aborts can
          // fire between iterations — a client disconnects while a tool runs, or
          // the turn budget expires — and without this the loop would open one
          // more provider stream and only notice once that stream rejected. An
          // already-aborted signal is not observed by an in-flight race, so the
          // check has to be explicit and at the top.
          if (turnSignal.aborted) {
            throw abortCtrl.signal.aborted
              ? new Error('Assist turn aborted: client disconnected')
              : new Error(`Assist turn exceeded its ${TURN_BUDGET_MS.toString()}ms wall-clock budget at dispatch iteration ${loop.toString()} of ${MAX_DISPATCH_LOOPS.toString()}`);
          }
          // Stream lifecycle (W15): the turn-level AbortController is threaded into
          // the provider so a client disconnect terminates the vendor stream
          // without exhausting tokens. The adapter accumulates + parses chunked
          // tool arguments internally and emits a COMPLETE tool-call event.
          // RES-SVC-15: `turnSignal`, not `abortCtrl.signal` — it already
          // INCLUDES the client-disconnect signal, and adds the turn deadline.
          armIdle();

          try {
            requestSent = true;
            for await (const ev of provider.streamTurn(req, AbortSignal.any([turnSignal, idleCtrl.signal]))) {
              clearIdle();
              responseBegan = true;
              if (ev.type === 'text-delta') {
                currentText += ev.text;
                this.stream.emitTextDelta(sink, assistantMsg.id, ev.text);
              } else if (ev.type === 'tool-call') {
                toolUsesThisLoop.push({ id: ev.id, name: ev.name, input: ev.input });
                // Defense-in-depth (P0.1): a misbehaving model can put a raw
                // secret-shaped string in a tool argument. Scrub those leaves before
                // the value reaches the browser SSE channel; the REAL `input` stays
                // in toolUsesThisLoop for dispatch.
                this.stream.emitToolCall(sink, assistantMsg.id, ev.id, ev.name as AssistToolNameENUM, hideSecretsInToolArgs(ev.name, ev.input, workingFlowData, this.componentsService));
              } else if (ev.type === 'usage') {
                reported = ev.usage;
                totalInputTokens += ev.usage.inputTokens;
                totalOutputTokens += ev.usage.outputTokens;
                totalCacheCreationTokens += ev.usage.cacheCreationTokens;
                totalCacheReadTokens += ev.usage.cacheReadTokens;
              } else if (ev.type === 'stop') {
                stopReason = ev.reason;
                replay = ev.replay;
              }
              armIdle();
            }
          } finally {
            clearIdle();
          }
        } catch (e) {
          // A stall is reported as a stall, with a fixed message: the raw abort
          // reads "This operation was aborted", which says nothing about which
          // side gave up. Client-disconnect wins the tie — the client is gone, so
          // whether the provider also went quiet is beside the point.
          const err =
            idleCtrl.signal.aborted && !abortCtrl.signal.aborted
              ? Object.assign(new Error(`Assist provider stream stalled: no event for ${STREAM_IDLE_TIMEOUT_MS.toString()}ms`), { code: ASSIST_STREAM_STALLED_CODE })
              : e instanceof Error
                ? e
                : new Error(String(e));
          if (responseBegan || (requestSent && (abortCtrl.signal.aborted || idleCtrl.signal.aborted))) notCharged = unreportedUsageOf(req, currentText, reported);
          if (abortCtrl.signal.aborted) {
            // Client disconnected mid-stream (W15 abort): sink.close fired
            // abortCtrl.abort, so the Anthropic stream rejected here. Without this
            // branch the placeholder assistant message (persisted above) is left
            // empty and orphaned. Persist any text streamed before the break, then
            // finalize — or delete the row if nothing was produced — so the
            // conversation never carries a blank assistant turn. Swallow the abort:
            // the client is gone and the sink is already closed (emits are no-ops).
            if (currentText) blocks.push({ kind: 'text', text: currentText });
            if (blocks.length > 0) {
              await this.persistEndOfTurnWithRepair(onEndOfTurn, blocks, sink, assistantMsg.id, true);
              await this.finalizeAssistantMessage(assistantMsg.id, orgId, actorUserId, blocks, totalInputTokens, totalOutputTokens, totalCacheCreationTokens, totalCacheReadTokens, resolved.modelId, resolved.source, sink);
            } else {
              await this.msgRepo.delete({ id: assistantMsg.id, organizationId: orgId });
            }
            this.logger.log(`runTurn[${surface}]: stream aborted (client disconnect) iter=${loop} — finalized ${blocks.length} partial block(s)`);
            return;
          }
          // ASMISC-2 / ASMISC-2-GAP2: the enclosing finally releases both holds
          // so a transient Anthropic failure doesn't leak cap.
          this.logger.error(`runTurn[${surface}]: provider stream error iter=${loop} model=${resolved.modelId} msg=${err.message}`, err.stack);
          // SVC-BUG-165: a mid-turn provider error (429/529 — common in multi-tool turns)
          // after earlier dispatch iterations COMPLETED must not orphan the placeholder
          // assistant row empty. Persist whatever was produced (+ an error block) and
          // finalize with the accumulated totals BEFORE rethrowing to the controller.
          // That includes the flow: the conversation keeps the calls of the finished
          // iterations, so their edits have to be saved with it.
          // Best-effort: a finalize failure must not mask the original provider error.
          try {
            if (currentText) blocks.push({ kind: 'text', text: currentText });
            await this.persistEndOfTurnWithRepair(onEndOfTurn, blocks, sink, assistantMsg.id, true);
            blocks.push({ kind: 'error', code: 'provider_stream_error', message: redactSecretsFromText(err.message) });
            await this.finalizeAssistantMessage(assistantMsg.id, orgId, actorUserId, blocks, totalInputTokens, totalOutputTokens, totalCacheCreationTokens, totalCacheReadTokens, resolved.modelId, resolved.source, sink, true);
          } catch (finalizeErr) {
            this.logger.error(`runTurn[${surface}]: failed to finalize after provider stream error: ${finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr)}`);
          }
          throw err;
        }

        this.logger.log(`runTurn[${surface}]: iter=${loop} done text=${currentText.length}c tools=${toolUsesThisLoop.length}` + (toolUsesThisLoop.length > 0 ? ` toolNames=[${toolUsesThisLoop.map((t) => t.name).join(',')}]` : ''));
        // The adapter already withheld any tool call. Keep a cut-off answer's text,
        // drop a refused or malformed one, say what happened, and let the normal
        // end of the turn save, finalize and meter what earlier iterations did.
        if (stopReason !== 'complete') {
          if (currentText && stopReason === 'max_tokens') blocks.push({ kind: 'text', text: currentText });
          const { code, message } = stopReasonError(stopReason);
          this.logger.warn(`runTurn[${surface}]: response ended with ${stopReason} iter=${loop} model=${resolved.modelId}`);
          blocks.push({ kind: 'error', code, message });
          this.stream.emitError(sink, assistantMsg.id, code, message);
          endedEarly = true;
          break;
        }

        if (currentText) blocks.push({ kind: 'text', text: currentText });
        for (const tu of toolUsesThisLoop) {
          blocks.push({
            kind: 'tool-call',
            callId: tu.id,
            toolName: tu.name as AssistToolNameENUM,
            // Persist a redacted copy of the args (P0.1) so a raw secret-shaped
            // value can never land in the conversation DB. Dispatch below still
            // uses the real `tu.input`.
            args: hideSecretsInToolArgs(tu.name, tu.input, workingFlowData, this.componentsService),
          });
        }

        if (toolUsesThisLoop.length === 0) {
          // F5 soft settle-retry: a flow-surface turn that ENDS on a prose question
          // usually means the model is asking for values it should collect via
          // request_user_input (which always suspends — so reaching settle proves no
          // form was offered this dispatch). Nudge once, transiently (the nudge is
          // NOT persisted to blocks/history), and let the model re-emit; the second
          // settle always stands. Fail-open: any detector error settles normally.
          if (surface === 'flow' && !settleNudgeUsed && endsInterrogative(currentText)) {
            settleNudgeUsed = true;
            this.logger.log('assist settle-nudge fired', { conversationId: conv.id, organizationId: orgId, flowId });
            pendingMessages = [...pendingMessages, { role: 'assistant', content: [{ kind: 'text', text: currentText }], replay }, { role: 'user', content: [{ kind: 'text', text: SETTLE_NUDGE_TEXT }] }];
            continue;
          }

          // Q4 (FLOWIO-TYPES-FU): attempt the end-of-turn flow save HERE, at the
          // natural settle point, so a model-fixable validation failure (422) can
          // be surfaced in-band and retried within the SAME turn — mirroring F5's
          // settle-nudge mechanism above. One repair chance per dispatch
          // (flowSaveRepairUsed); the retry's outcome (saved, or still invalid)
          // stands either way. The after-loop fallback below is skipped once this
          // fires (endOfTurnPersisted) so a cap-exhaustion exit never double-persists.
          if (onEndOfTurn) {
            const repairNote = await this.persistEndOfTurnWithRepair(onEndOfTurn, blocks, sink, assistantMsg.id, flowSaveRepairUsed);
            endOfTurnPersisted = repairNote === undefined;
            if (repairNote) {
              flowSaveRepairUsed = true;
              // No text means no assistant message to send: vendors reject an empty one.
              const answer: LlmMessage[] = currentText ? [{ role: 'assistant', content: [{ kind: 'text', text: currentText }], replay }] : [];
              pendingMessages = [...pendingMessages, ...answer, { role: 'user', content: [{ kind: 'text', text: repairNote }] }];
              continue;
            }
          }
          break; // no more tool calls — final text reached
        }

        // Dispatch each tool call.
        const dctx: DispatchContext = {
          orgId,
          actorUserId,
          flowId,
          conversationId: conv.id,
          assistantMessageId: assistantMsg.id,
          workingFlowData,
          sink,
          blocks,
          history: allMsgs,
          autonomyOverrides,
          stopped: abortCtrl.signal,
          saveWorkingFlow: onSaveForTool,
          onFlowShown,
        };
        const toolResults: Array<{ tool_use_id: string; content: string; isError?: boolean }> = [];
        for (const tu of toolUsesThisLoop) {
          const outcome = await this.dispatchOneTool(tu, dctx);
          if (outcome.kind === 'suspend') {
            // A deferred form (request_user_input) OR a confirmation-required gate
            // paused the turn. dispatchOneTool already pushed the suspend block and
            // emitted the SSE event; we mirror the form-deferral teardown here:
            // persist any pre-suspend workingFlowData mutations (so the resume turn
            // doesn't reload a stale graph) then finalize + exit the turn.
            // T2: a suspended turn is not complete, so its undo is stored but not
            // offered (`paused` in onSuspendPersist) until the resumed turn has ended.
            // FLOW only: persist the working graph before the pause (ORG omits).
            // MUST be non-fatal: the form SSE has already been delivered, so a
            // persist throw here must NOT skip the finalize below — otherwise the
            // request_user_input tool_use + form-prompt blocks are never stored and
            // the resumed form-submission orphans its tool_result → permanent 400.
            await this.persistFlowSafely(onSuspendPersist, blocks, sink, assistantMsg.id);
            await this.finalizeAssistantMessage(assistantMsg.id, orgId, actorUserId, blocks, totalInputTokens, totalOutputTokens, totalCacheCreationTokens, totalCacheReadTokens, resolved.modelId, resolved.source, sink);
            return;
          }
          toolResults.push({ tool_use_id: tu.id, content: outcome.content, isError: outcome.isError });
        }

        // Append the assistant's tool_use turn + the tool_result turn for next loop
        // (neutral blocks; the adapter serializes to its wire format).
        pendingMessages = [
          ...pendingMessages,
          {
            role: 'assistant',
            content: [
              ...(currentText ? [{ kind: 'text' as const, text: currentText }] : []),
              ...toolUsesThisLoop.map((tu) => ({
                kind: 'tool_use' as const,
                id: tu.id,
                name: tu.name,
                input: tu.input,
              })),
            ],
            replay,
          },
          {
            role: 'user',
            content: toolResults.map((tr) => ({
              kind: 'tool_result' as const,
              toolUseId: tr.tool_use_id,
              content: tr.content,
              ...(tr.isError ? { isError: true } : {}),
            })),
          },
        ];
      }
      // If the loop ran to the cap (MAX_DISPATCH_LOOPS) and the last iteration
      // still had pending tool uses, the assistant message has N tool-call blocks
      // but no final text. Log a warning so ops can detect runaway tool loops.
      // The message is still finalized below so the turn closes cleanly.
      if (!endedEarly && blocks.length > 0 && !blocks.some((b) => b.kind === 'text')) {
        this.logger.warn(`dispatch loop cap hit after ${MAX_DISPATCH_LOOPS} iterations without final text`, { surface, flowId, conversationId: conv.id, organizationId: orgId });
      }

      // FLOW only: end-of-turn working-graph tail (unwired-flow lint + persist +
      // undo snapshot). The ORG surface has no working graph, so it omits this.
      // Non-fatal: a failed end-of-turn persist must not skip the finalize below
      // (which would lose the whole assistant message from history) — surface it
      // as an error block instead and still close the turn cleanly. Skipped when
      // the natural-settle branch above already attempted it (endOfTurnPersisted)
      // — this fallback only fires when the turn ends some other way: the
      // MAX_DISPATCH_LOOPS cap, or a refused or cut-off response. `repairAlreadyUsed` is forced `true` here regardless
      // of `flowSaveRepairUsed`: there is no loop left to continue on a 422, so a
      // repair note would otherwise be silently discarded instead of surfaced —
      // this keeps a cap-exhaustion 422 on today's unchanged error-block path.
      if (!endOfTurnPersisted) {
        await this.persistEndOfTurnWithRepair(onEndOfTurn, blocks, sink, assistantMsg.id, true);
      }
      await this.finalizeAssistantMessage(assistantMsg.id, orgId, actorUserId, blocks, totalInputTokens, totalOutputTokens, totalCacheCreationTokens, totalCacheReadTokens, resolved.modelId, resolved.source, sink);
    } finally {
      // All is saved. The next turn need not wait for the billing.
      await endLease();
      // The one place that meters, so every way out of the turn (settle, suspend,
      // refusal, stream error, stall, disconnect, failed save) meters once. The
      // totals hold what the vendor reported for each response, finished or not.
      await this.meterTurnSpend({
        orgId,
        surface,
        conv,
        flowId,
        assistantMessageId: assistantMsg.id,
        resolved,
        holds,
        usage: { inputTokens: totalInputTokens, outputTokens: totalOutputTokens, cacheCreationTokens: totalCacheCreationTokens, cacheReadTokens: totalCacheReadTokens },
        notCharged,
      });
      // ASMISC-2-GAP2 + R4b: free the pre-turn holds now that the turn has
      // reached a terminal state. Naming the hold on the POST above already
      // consumed it inside token-svc's own transaction, and the release then
      // answers `noop`, which is exactly why it can stay unconditional. When
      // nothing was metered (budget block, a failed post) this is what actually
      // hands the capacity back; leaving a hold to its TTL double-counts the
      // spend and causes false budget blocks for high-frequency Assist users.
      //
      // The heartbeat is stopped FIRST: a timer still extending a hold we are
      // about to release is pure load on token-svc, and `stop()` deliberately
      // does not alter `isAlive()` (which the settle above has already read).
      //
      // Belt-and-braces: BudgetGate.releaseCredits already swallows its own
      // errors, but we ALSO guard here so a contract regression in it can
      // never throw out of this finally and mask the turn's real outcome (or, on
      // the error path, replace the original error). A failed release is at worst
      // a brief over-reservation that token-svc's TTL reaps — never user-visible.
      await this.releaseTurnCredits(surface, orgId, holds);
    }
  }

  private async releaseTurnCredits(surface: AssistSurface, orgId: string, holds: TurnSpendHolds): Promise<void> {
    try {
      for (const hold of holds.credits) hold.stop();
      await Promise.all(holds.credits.map((hold) => this.budgetGate.releaseCredits(orgId, hold.reservationId)));
    } catch (releaseErr) {
      this.logger.warn(`runTurn[${surface}]: hold release failed orgId=${orgId} err=${String(releaseErr)} — the reservation will expire via TTL`);
    }
  }

  /**
   * ASMISC-2 + ASMISC-9: reserve the turn's credits ONCE, before the dispatch
   * loop, instead of re-checking per iteration (up to 16×). The atomic reserve
   * closes the check-then-use race (concurrent turns can't all pass a stale
   * check and overspend); doing it once per turn also bounds a degraded
   * token-svc to a single 2s wait per turn rather than 16×2s.
   *
   * bryced ruling 2026-08-06: EVERY turn takes the hold, regardless of
   * funding source — supersedes the 2026-08-02 posture that gave a BYO turn
   * a read-only check and no hold. BYO's provider bill is still paid
   * straight to the vendor by the org's own key and token-svc still waives
   * CREDITS for the recorded event (source BYO prices a real charge of
   * zero), so this hold always nets to zero on settle for a BYO turn — but
   * taking it closes the SAME check-then-act race for BYO that R4b already
   * closed for platform-funded turns: without a hold, N concurrent BYO
   * turns all read the same pre-burst credit snapshot and all proceed, so a
   * credit-exhausted org could still drive unbounded BYO-funded assistant
   * activity through the read-only check alone. `reserveCreditsForPlatformCost`
   * is safe to reuse here despite its PLATFORM-flavoured name: the peg
   * conversion it performs sizes the HOLD amount only, never the eventual
   * charge, and the charge for a BYO event is computed by token-svc's BYO
   * arm (always zero) independent of the reservation.
   *
   * Answers what to tell the user when it was refused, and fills `holds` otherwise.
   */
  private async reserveTurnCredits(orgId: string, modelId: string, holds: TurnSpendHolds): Promise<{ code: string; message: string } | null> {
    try {
      // ADMISSION → 'deny' on all three calls below (SVC-SEC-054 ruling #18).
      // This block runs BEFORE compaction, before the system prompt is built
      // and before the first provider stream, so no tokens have been burned:
      // the turn has not started costing money yet. The ruling's accepted
      // cost is explicit here — a token-svc outage is an Assist outage.
      await this.holdCreditsFor(orgId, modelId, holds, null, 'deny');
      if (holds.credits.length === 0) {
        // No hold, for a reason that is OUR fault (unpriceable model, missing
        // or unreadable peg, a replayed key) — never the org's. Fall back to
        // the read-only gate so the credits CHECK does not silently disappear
        // along with the hold. A genuine over-allotment still throws.
        //
        // Reachable only when token-svc ANSWERED without granting a hold —
        // a degraded reserve above already threw under 'deny'.
        await this.budgetGate.assertCreditsAvailable(orgId, 'deny');
      }
      return null;
    } catch (e) {
      const denial = this.budgetDenialFor(e);
      if (denial) return denial;
      throw e;
    }
  }

  /**
   * The last step before runTurn: stores the user's message or answer, and the
   * assistant message that the turn fills. Everything that may fail for a moment
   * comes before it. An answer counts once (persistAnswer), so its credits are
   * reserved first: when they are refused the user is told, nothing is stored, and
   * the same answer can be given again (svc-924-02). Null when that happened. A
   * refused text turn stays in the conversation, with the reason as its reply.
   */
  private async openTurn(
    surface: ChatSurface,
    conversationId: string,
    orgId: string,
    actorUserId: string,
    body: StartAssistMessageDTO,
    modelId: string,
    sink: SseSink,
  ): Promise<{ persistedUserMessage: AssistMessage; assistantMsg: AssistMessage; holds: TurnSpendHolds } | null> {
    const holds: TurnSpendHolds = { credits: [], heldCents: 0 };
    // It may have waited for the turn before it (svc-1015-09).
    const lost = await this.lostAccess(surface, orgId, actorUserId);
    if (lost) {
      this.stream.emitError(sink, '', lost.code, lost.message);
      sink.close();
      return null;
    }
    try {
      if (body.formSubmission) {
        const denial = await this.reserveTurnCredits(orgId, modelId, holds);
        if (denial) {
          this.stream.emitError(sink, '', denial.code, denial.message);
          sink.close();
          return null;
        }
      }
      const persistedUserMessage = await this.persistInboundUserMessage(conversationId, orgId, actorUserId, body, sink);
      const assistantMsg = await this.persistMessage(conversationId, orgId, actorUserId, AssistMessageRoleENUM.ASSISTANT, []);
      sink.answerId = assistantMsg.id;
      return { persistedUserMessage, assistantMsg, holds };
    } catch (e) {
      await this.releaseTurnCredits(surface, orgId, holds);
      throw e;
    }
  }

  /**
   * Meter one turn's spend on token-svc, settling the platform holds against the
   * charge in the same POST. Called once per turn, from runTurn's `finally`.
   *
   * It meters what the vendor reported. A response that broke off counts with
   * what was known by then: Anthropic reports the input at the start, OpenAI
   * reports nothing until the end. The rest is not charged; an estimate of it goes
   * into the metadata, also when the vendor reported nothing at all.
   *
   * `assistantMessageId` is the idempotency key, so a replay of the same turn can
   * never double-charge. The row itself may be gone (a turn that disconnected
   * before it produced anything).
   *
   * Never rejects: a throw here would replace the turn's real outcome.
   */
  private async meterTurnSpend(params: {
    orgId: string;
    surface: AssistSurface;
    conv: AssistConversation;
    flowId?: string;
    assistantMessageId: string;
    resolved: RunTurnParams['resolved'];
    holds: TurnSpendHolds;
    usage: { inputTokens: number; outputTokens: number; cacheCreationTokens: number; cacheReadTokens: number };
    notCharged: ReturnType<typeof unreportedUsageOf>;
  }): Promise<void> {
    const { orgId, surface, conv, flowId, assistantMessageId, resolved, holds, usage, notCharged } = params;
    // A turn that never reached the provider (budget block, an empty resume)
    // burned nothing. Posting a zero-token event would put a meaningless row in
    // the org's ledger for every blocked attempt.
    if (!notCharged && usage.inputTokens + usage.outputTokens + usage.cacheCreationTokens + usage.cacheReadTokens === 0) return;

    try {
      await this.usageRecorder.recordAssistUsage({
        organizationId: orgId,
        eventName: 'assist_turn',
        idempotencyKey: assistTurnUsageKey(assistantMessageId),
        source: resolved.source,
        provider: resolved.provider,
        modelId: resolved.modelId,
        usage,
        occurredAt: new Date(),
        creditReservationId: this.liveCreditHoldId(orgId, surface, holds),
        metadata: { surface, conversationId: conv.id, assistantMessageId, ...(flowId ? { flowId } : {}), ...(notCharged ? { estimatedNotCharged: notCharged } : {}) },
      });
    } catch (e) {
      this.logger.warn(`runTurn[${surface}]: usage metering threw for message=${assistantMessageId}: ${(e as Error).message} — the turn stands, the spend is unbilled`);
    }
  }

  /**
   * The credit hold to name on the usage POST, or null if it died mid-turn.
   *
   * The heartbeat flips the handle dead when token-svc reports the hold
   * `expired` (reaper reclaimed it) or `noop` (already released/consumed). By
   * the time we are here the LLM call has happened and the money is spent, so
   * "re-gate" cannot mean "refuse" — it means exactly one thing: do not name the
   * dead id. The capacity behind an expired reservation was handed back and may
   * already belong to a DIFFERENT hold, so consuming it would settle someone
   * else's reservation with this turn's charge.
   *
   * Dropping the id costs only the netting. The charge itself still lands:
   * token-svc's PLATFORM arm computes the credit charge from the event's own
   * cost and the peg, independently of `creditReservationId`, which only drives
   * `CreditReservationService.consumeIn`.
   *
   * WARN, not debug: a hold dying under an active heartbeat means either
   * token-svc was unreachable for longer than the max-hold TTL or its reaper is
   * racing the heartbeat, and both are worth seeing.
   */
  private liveCreditHoldId(orgId: string, surface: AssistSurface, holds: TurnSpendHolds): string | null {
    const live = holds.credits.find((hold) => hold.isAlive());
    if (!live && holds.credits.length > 0) {
      this.logger.warn(`runTurn[${surface}]: every credit hold for org=${orgId} died mid-turn — posting usage WITHOUT one. The charge still lands (token-svc prices PLATFORM credits from actual cost, not from the hold); only the netting is lost.`);
    }
    return live?.reservationId ?? null;
  }

  /**
   * Run a working-flow persist step (suspend / end-of-turn) so a failure can
   * NEVER wedge the turn. These persists run BEFORE the assistant message is
   * finalized; letting one throw would skip finalizeAssistantMessage, so the
   * assistant's tool_use / form-prompt blocks are never stored — yet on a
   * suspend the form SSE was already delivered. The resumed form-submission would
   * then orphan its tool_result and every later turn 400s ("unexpected
   * tool_use_id found in tool_result blocks"), permanently un-sending the
   * conversation. Instead we convert the failure into a user-visible error block +
   * SSE error and let the turn finalize normally. The flow simply isn't saved this
   * turn (the model can retry once the user answers); the conversation stays alive.
   *
   * Used ONLY by onSuspendPersist (a form-prompt pause): unlike
   * onConfirmResumePersist / onEndOfTurn, that persist is the LAST thing that
   * happens before the turn ends — there is no next dispatch-loop iteration
   * within this turn for the model to react to a repair note, so a 422 here
   * gets the plain static error block rather than
   * attemptPersistWithOptionalRepair's in-band retry (FLOWIO-TYPES-FU (e)).
   */
  private async persistFlowSafely(persist: (() => Promise<unknown>) | undefined, blocks: AssistMessageBlock[], sink: SseSink, messageId: string): Promise<void> {
    if (!persist) return;
    try {
      await persist();
    } catch (e) {
      this.reportPersistFailure(e, blocks, sink, messageId);
    }
  }

  private reportPersistFailure(e: unknown, blocks: AssistMessageBlock[], sink: SseSink, messageId: string): void {
    const message = describeFlowPersistError(e);
    this.logger.error(`flow persist failed (non-fatal — turn continues): ${message}`, (e as Error)?.stack);
    const code = isFlowChangedMeanwhile(e) ? FLOW_CHANGED_MEANWHILE_CODE : e instanceof AccessLostException ? e.code : 'flow_persist_failed';
    // Said once: neither comes back within a turn.
    if (e instanceof AccessLostException && blocks.some((b) => b.kind === 'error' && b.code === code)) return;
    // Every later save of the turn is refused too. The last one names all that was not saved.
    const earlier = code === FLOW_CHANGED_MEANWHILE_CODE ? blocks.findIndex((b) => b.kind === 'error' && b.code === code) : -1;
    if (earlier >= 0) blocks.splice(earlier, 1);
    blocks.push({ kind: 'error', code, message });
    this.stream.emitError(sink, messageId, code, message);
  }

  /**
   * Shared core for a flow-persist attempt that may convert a first-attempt 422
   * into a model-facing repair note instead of a static error block (Q4 /
   * FLOWIO-TYPES-FU (e)). A 422 from the flow-graph validator is something the
   * MODEL caused and can fix (missing field, bad type, dangling edge) — unlike a
   * transient/infra failure, handing the user a static "flow_persist_failed"
   * block just makes them relay the error back to the model manually, killing
   * the model's chance to self-correct within the same turn.
   *
   * `allowRepair` is false once the turn's one-shot repair budget is already
   * spent (see flowSaveRepairUsed in runTurn — SHARED across every call site
   * that uses this helper, so a turn can never get more than one repair loop
   * total, regardless of which persist step first hits the 422) — that case,
   * and any NON-422 failure even with budget remaining, falls back to today's
   * unchanged behavior: a user-visible `flow_persist_failed` error block,
   * logged, turn still finalizes normally. Returns the repair note text on a
   * successful repair-eligible catch, else undefined.
   */
  private async attemptPersistWithOptionalRepair(persist: () => Promise<unknown>, blocks: AssistMessageBlock[], sink: SseSink, messageId: string, allowRepair: boolean): Promise<string | undefined> {
    try {
      await persist();
      return undefined;
    } catch (e) {
      if (allowRepair && isFlowValidation422(e)) {
        this.logger.log(`attemptPersistWithOptionalRepair: flow save failed validation (422) — issuing an in-band repair note, turn continues: ${(e as Error)?.message}`);
        return buildFlowSaveRepairNote(e);
      }
      this.reportPersistFailure(e, blocks, sink, messageId);
      return undefined;
    }
  }

  /**
   * End-of-turn flow persist with ONE model-facing repair retry (Q4,
   * FLOWIO-TYPES-FU). The FIRST 422 this turn (repairAlreadyUsed=false) is
   * caught by {@link attemptPersistWithOptionalRepair} and converted into an
   * in-band "System note" (transient — mirrors F5's SETTLE_NUDGE_TEXT, never
   * pushed to `blocks`) which the caller feeds back into pendingMessages and
   * loops once more (runTurn's settle branch). Calls `onEndOfTurn` EXACTLY ONCE
   * — never delegates to persistFlowSafely, which would re-invoke it. Returns
   * the repair note on a first-attempt 422 (with budget remaining), else
   * undefined.
   */
  private async persistEndOfTurnWithRepair(onEndOfTurn: ((finalBlocks: AssistMessageBlock[]) => Promise<void>) | undefined, blocks: AssistMessageBlock[], sink: SseSink, messageId: string, repairAlreadyUsed: boolean): Promise<string | undefined> {
    if (!onEndOfTurn) return undefined;
    return this.attemptPersistWithOptionalRepair(() => onEndOfTurn(blocks), blocks, sink, messageId, !repairAlreadyUsed);
  }

  /**
   * Confirmation-resume pre-step flow persist with the same model-facing repair
   * note on a first-attempt 422 (FLOWIO-TYPES-FU (e) residual). Mirrors
   * persistEndOfTurnWithRepair but for the pre-step, which runs BEFORE the
   * dispatch loop's first stream call — so a returned repair note can simply
   * ride alongside the confirmed tool's tool_result in the SAME user turn (see
   * the call site) rather than needing a "loop once more" continue. Always
   * offers the repair chance (the pre-step runs at most once per turn, so there
   * is no per-call-site budget to track here) — the caller is responsible for
   * marking the SHARED per-turn flowSaveRepairUsed flag when a note comes back,
   * so a later onEndOfTurn 422 this same turn does not get a second chance.
   *
   * Deliberately NOT used for onSuspendPersist: that persist happens right
   * before the turn ends on a suspend (a request_user_input form prompt), so
   * there is no next stream iteration within THIS turn for the model to react
   * to a note — onSuspendPersist keeps persistFlowSafely's plain behavior.
   */
  private async persistConfirmResumeWithRepair(persist: (() => Promise<unknown>) | undefined, blocks: AssistMessageBlock[], sink: SseSink, messageId: string): Promise<string | undefined> {
    if (!persist) return undefined;
    const note = await this.attemptPersistWithOptionalRepair(persist, blocks, sink, messageId, true);
    return note ?? this.notSavedNote(blocks);
  }

  /** For the model, when a change of its turn was not saved because the flow had changed. */
  private notSavedNote(blocks: AssistMessageBlock[]): string | undefined {
    const refused = blocks.find((b) => b.kind === 'error' && b.code === FLOW_CHANGED_MEANWHILE_CODE);
    return refused?.kind === 'error' ? noteForModel(refused.message) : undefined;
  }

  /**
   * Persist the inbound user-side block(s) for a turn and emit the
   * form-submission echo when resuming. Surface-agnostic (no flow context); used
   * by BOTH the FLOW (sendUserMessage) and ORG (sendOrgUserMessage) entries.
   * Returns the persisted row so the caller can defensively merge it into the
   * read-replica history (lag guard).
   */
  private async persistInboundUserMessage(conversationId: string, orgId: string, actorUserId: string, body: StartAssistMessageDTO, sink: SseSink): Promise<AssistMessage> {
    if (body.text) {
      return this.persistMessage(conversationId, orgId, actorUserId, AssistMessageRoleENUM.USER, [{ kind: 'text', text: body.text }]);
    }
    if (body.formSubmission && this.isConfirmationSubmission(body.formSubmission.values)) {
      // Confirmation resume: persist the user's decision as a TOOL-role
      // form-submission block whose `values` is the { __confirmation, confirmed }
      // object. This reuses the form-resume machinery (history → confirmationStatus
      // → re-dispatch in the pre-step) without the secret-redaction path: a
      // confirmation carries only booleans, never field values, so there is
      // nothing to redact and no form-prompt descriptor to look up.
      const confirmation: AssistConfirmationSubmission = { __confirmation: true, confirmed: body.formSubmission.values.confirmed === true };
      const persisted = await this.persistAnswer(conversationId, orgId, actorUserId, {
        kind: 'form-submission',
        callId: body.formSubmission.callId,
        values: confirmation,
      });
      // Echo the confirmation decision for transcript continuity (same SSE event
      // the web client renders for form submissions). messageId MUST be the
      // persisted TOOL-message id, NOT the conversationId — the web keys the
      // streamed block (and any secret-from-form POST that follows in the same
      // resumed stream) off this id, and a conversationId here poisons that lookup.
      this.stream.emitFormSubmission(sink, persisted.id, body.formSubmission.callId, confirmation);
      return persisted;
    }
    if (body.formSubmission) {
      // ASMISC-15: redact field-kind-aware, not by a blanket 32-char threshold.
      // Look up the form-prompt descriptor for this callId so we redact only
      // `kind: 'secret'` fields (regardless of length) — a long but non-secret
      // free-text answer (e.g. a long Slack channel name) now survives.
      const secretFieldNames = await this.loadSecretFieldNames(conversationId, orgId, body.formSubmission.callId);
      // isConfirmationSubmission() guard above already narrowed this branch to
      // non-confirmation submissions, so `values` is AssistFormSubmissionValues.
      const redactedValues = this.redactSecretValues(body.formSubmission.values as AssistFormSubmissionValues, secretFieldNames);
      const persisted = await this.persistAnswer(conversationId, orgId, actorUserId, {
        kind: 'form-submission',
        callId: body.formSubmission.callId,
        values: redactedValues,
      });
      // messageId MUST be the persisted TOOL-message id, NOT the conversationId
      // (see the confirmation branch above) — otherwise the web attaches this
      // echo (the FIRST event of a resumed stream) to a phantom message id, and
      // because ensureInflight sticks to that id, the FOLLOWING credential
      // form-prompt inherits it and every secret-from-form POST 404s.
      this.stream.emitFormSubmission(sink, persisted.id, body.formSubmission.callId, redactedValues);
      return persisted;
    }
    throw new BadRequestException('text or formSubmission required');
  }

  // Writes the in-memory workingFlowData back to the persisted draft and emits
  // FLOW_MUTATED. Called both at end-of-turn AND immediately before a
  // form-prompt suspend so the next turn's reload of flow.data preserves any
  // mutations the model has already made.
  private async persistWorkingFlow(
    orgId: string,
    flowId: string,
    workingFlowData: AssistToolWorkingFlowData,
    actorUserId: string,
    conversationId: string,
    sink: SseSink,
    left: AbortSignal,
    messageId: string,
    blocks: AssistMessageBlock[],
    guard: TurnLease['guard'],
    saved: SavedFlow,
    shown: FlowGraph[],
    always = false,
  ): Promise<SavedFlow> {
    // FU-8: content-aware skip. When the working graph is the one that is already
    // persisted (stable hash, viewport-excluded), do nothing — no new flow_versions row,
    // no FLOW_MUTATED. This kills the version bloat from every no-op assist turn
    // (incl. pure Q&A) and the one-version draft/published drift after a publish.
    // Returns what is persisted now.
    if (!always && stableGraphHash(workingFlowData) === stableGraphHash(saved.graph)) {
      this.logger.log(`sendUserMessage: persistWorkingFlow skipped — working graph unchanged vs persisted draft (no new version, no FLOW_MUTATED)`);
      return saved;
    }
    this.logger.log(
      `sendUserMessage: persisting workingFlowData nodes=${workingFlowData.nodes.length} edges=${workingFlowData.edges.length}` +
        ` nodeIds=[${workingFlowData.nodes.map((n) => n.id).join(',')}]` +
        ` componentIds=[${workingFlowData.nodes
          .map((n) => {
            const cid = (n.data as { componentId?: unknown }).componentId;
            return typeof cid === 'string' ? cid : '<missing>';
          })
          .join(',')}]`,
    );
    // The tools have changed the graph in memory only. This is where all of it becomes a change of the flow (svc-1015-09).
    await this.actingPermissions('flow', orgId, actorUserId);
    const graph = structuredClone<FlowGraph>(workingFlowData);
    let written: Written | SavedByPerson;
    try {
      written = await this.saveOver(saved, orgId, flowId, graph, shown, actorUserId, guard);
    } catch (e) {
      // Log node/edge digest (ids + componentIds only) to keep validation failures
      // diagnosable without serializing input values or {variableName} refs into
      // the log (log-hygiene: no secret-adjacent data in error logs).
      const response = (e as { response?: { errors?: unknown } })?.response;
      const nodeDigest = workingFlowData.nodes.map((n) => ({ id: n.id, componentId: (n.data as Record<string, unknown>)?.componentId }));
      this.logger.error(`sendUserMessage: updateData failed errors=${JSON.stringify(response?.errors)} nodeCount=${workingFlowData.nodes.length} edgeCount=${workingFlowData.edges.length} nodes=${JSON.stringify(nodeDigest)}`);
      throw e;
    }
    if ('byPerson' in written) return written;
    this.events.emit(ASSIST_EVENTS.FLOW_MUTATED, {
      conversationId,
      flowId,
      organizationId: orgId,
      // LOW-2: include the real actor so the mutation-audit row attributes the
      // change to the user, not the SYSTEM sentinel.
      actorUserId,
      vertexCount: workingFlowData.nodes.length,
      edgeCount: workingFlowData.edges.length,
    });

    // Deliver any freshly-minted signing secret out-of-band: plaintext goes only
    // to the browser via SSE; conversation history records a plaintext-free
    // marker. The LLM context never contains the signing secret.
    for (const s of written.triggerSecrets) {
      if (!s.signingSecret) continue;
      const node = workingFlowData.nodes.find((n) => n.id === s.vertexId);
      const cidRaw = (node?.data as { componentId?: unknown } | undefined)?.componentId;
      const componentId = typeof cidRaw === 'string' ? cidRaw : '';
      if (left.aborted) {
        // Nobody saw it, and it is shown only once (svc-933-07).
        blocks.push({
          kind: 'error',
          code: 'trigger_secret_not_delivered',
          message: 'A new trigger got a signing secret, but it could not be shown, because the connection was closed before. Rotate the secret of the trigger on the canvas to get a new one.',
        });
        continue;
      }
      sink.emit({ type: 'trigger-secret', messageId, vertexId: s.vertexId, componentId, signingSecret: s.signingSecret });
      blocks.push({ kind: 'trigger-secret-delivered', vertexId: s.vertexId, componentId });
    }
    return { versionId: written.flowVersionId, graph, moved: written.moved };
  }

  /**
   * Saves a graph that started from `saved`. When somebody else has changed the flow since, theirs stays
   * (svc-947-01). It is the answer if it holds all that the turn changed, because the person saved what the
   * canvas showed of the turn (svc-956-01).
   */
  private async saveOver(saved: SavedFlow, orgId: string, flowId: string, graph: FlowGraph, shown: FlowGraph[], actorUserId: string, guard: TurnLease['guard']): Promise<Written | SavedByPerson> {
    try {
      return await this.flowsService.updateData(orgId, flowId, graph, actorUserId, guard, saved.versionId);
    } catch (e) {
      if (!isStaleVersion(e)) throw e;
      const now = await this.flowsService.getById(orgId, flowId, { fromWriter: true });
      const current = (now.data ?? { nodes: [], edges: [] }) as FlowGraph;
      // A new version with the same content, but for the places of the steps: there is nothing to lose.
      if (isSameFlow(current, saved.graph)) {
        takePositions(graph, saved.graph, current);
        return { moved: current, ...(await this.saveOver({ versionId: now.flowVersionId, graph: current }, orgId, flowId, graph, shown, actorUserId, guard)) };
      }
      const versions = await this.flowsService.graphsSavedSince(orgId, flowId, saved.versionId);
      const missing = changesMissing({ from: saved.graph, shown: [...shown, graph], saved: [...versions, current] });
      if (missing) throw flowChangedMeanwhile(missing);
      this.logger.log(`sendUserMessage: a person saved the changes of this turn already (version ${now.flowVersionId})`);
      return { versionId: now.flowVersionId, graph: current, byPerson: true };
    }
  }

  /**
   * Dispatch a single LLM-requested tool call. Extracted from the dispatch loop
   * so BOTH the in-loop path AND the confirmation-resume pre-step reuse the exact
   * same RBAC gate, confirmation gate, schema validation, secret redaction,
   * mutation-snapshot and error handling — no duplicated/forked logic.
   *
   * Side effects: pushes blocks onto `dctx.blocks` and emits SSE events. Returns
   * either a tool_result `content` to feed Anthropic, or a `suspend` signal when
   * the call must pause the turn (deferred form OR confirmation-required). On
   * suspend, the suspend block has already been pushed + emitted; the caller owns
   * the persist-working-flow + finalize + return teardown.
   */
  private async dispatchOneTool(tu: { id: string; name: string; input: unknown }, dctx: DispatchContext): Promise<DispatchOutcome> {
    const { orgId, actorUserId, flowId, conversationId, assistantMessageId, workingFlowData, sink, blocks, history, autonomyOverrides, onFlowShown, stopped, saveWorkingFlow } = dctx;
    // Every call that fails ends here: the history needs a result for each call, and so does the browser, whose card would say "running" until a reload.
    const failed = (code: string, message: string): DispatchOutcome => {
      const err = toToolFailure(code, message);
      blocks.push({ kind: 'tool-result', callId: tu.id, result: err, isError: true });
      this.stream.emitToolResult(sink, assistantMessageId, tu.id, err, true);
      return { kind: 'result', content: JSON.stringify(err), isError: true };
    };
    // Stop ends the turn between two tools. One that has started is finished, so no write is cut in the middle.
    if (stopped.aborted) return failed('turn_stopped', `${tu.name} was not run: the user stopped the turn first.`);
    // tu.name is an LLM-provided string; compare against the enum's string value.
    const tool = offeredAssistTools().find((t) => (t.name as string) === tu.name);
    if (!tool) {
      const err = `unknown tool: ${tu.name}`;
      blocks.push({ kind: 'error', code: 'unknown_tool', message: err });
      return failed('unknown_tool', err);
    }
    // Per-tool RBAC gate: tools call svc services directly, bypassing the
    // controller @RequirePermissions guard. We enforce `requiredPermissions`
    // here with the rights of this moment: a turn can last for minutes, and a person can lose
    // them, or staff their session, between two calls (svc-1008-02).
    const required = normalizePerms(tool.requiredPermissions);
    let permissions: UserPermissionEntryDTO[];
    try {
      permissions = await this.actingPermissions(flowId ? 'flow' : 'org', orgId, actorUserId);
    } catch (err) {
      // runTurn ends the turn after this answer.
      if (err instanceof AccessLostException) return failed('tool_permission_denied', `${tu.name} was not run. ${err.message}`);
      this.logger.error(`dispatch: could not read the rights of ${actorUserId} for ${tu.name}: ${(err as Error).message}`);
      return failed('tool_error', `${tu.name} was not run: svc could not check whether you may use it. Try again.`);
    }
    // SVC-SEC-154: fail-closed. A registered tool with NO declared requiredPermissions must
    // NOT dispatch — the prior normalizePerms(undefined)=[] → actorHolds([])=true vacuously
    // PASSED, so deleting the field (or a new tool omitting it) silently stripped all per-tool
    // RBAC (Assist tools bypass the controller PermissionsRESTGuard). The type now requires the
    // field; this backstops a runtime object that casts around it.
    if (required.length === 0 || !this.actorHolds(permissions, orgId, required)) {
      const message = required.length === 0 ? `${tu.name} cannot be dispatched: it declares no required permissions (configuration error).` : `You do not have permission to use ${tu.name} (requires ${required.join(', ')}).`;
      // Deliberately structured `{ error: { code, message } }` (NOT a flat
      // error string like the other dispatch error paths): the nested
      // `code` gives the model AND the web client a stable, machine-readable
      // discriminant for "permission denied" they can branch on, distinct
      // from generic tool errors. Keep this shape stable.
      return failed('tool_permission_denied', message);
    }
    try {
      const parsed = tool.inputSchema.parse(tu.input);
      // Build the tool context ONCE — it's passed both to confirmationSummary
      // (below) and to the handler (on invoke).
      // LOW-3: resolve the org's autonomy caps ONCE for this dispatch and thread
      // them into the tool context, so a consent card (begin_autonomous_fix)
      // quotes the org-resolved cap, not the platform default. Reused by the
      // self-driven-run backstop below.
      const autonomyCaps = resolveAutonomyCaps(autonomyOverrides);
      const ctx = this.buildToolContext(orgId, actorUserId, flowId, conversationId, assistantMessageId, workingFlowData, sink, autonomyCaps, stopped, saveWorkingFlow, permissions);

      const answer = this.confirmationStatus(history, tu.id);

      // ─── Autonomy backstop (B1 fix-loop) ─────────────────────────────────────
      // Bound runaway self-driven test re-runs. A test-mode run_flow initiated as
      // part of an ongoing run→fix→run loop (no fresh user instruction since the
      // last USER message) counts toward the cap. Outside an autonomous session the
      // user approves every fix via propose_flow_fix's confirmation gate; inside one
      // (begin_autonomous_fix consented) safe set_field fixes auto-apply and THIS cap
      // is the primary bound. Prod runs are gated by the confirmation block below, not
      // here. It comes before that block: nobody is asked about a run that is refused anyway. `blocks` already contains this run's tool-call block (pushed before
      // dispatch), so the assessment count includes the attempt. The cap is per-org
      // configurable (autonomyOverrides), clamped to safe bounds in resolveAutonomyCaps.
      // SVC-SEC-171: gate BOTH run_flow (flow surface) and run_flow_by_id (org surface)
      // against the self-driven-run cap. The org by-id variant enqueues real executions and
      // previously escaped the count + this backstop entirely. Prod runs are gated by the
      // confirmation block below, not here (hence the mode !== 'prod' guard).
      if ((tu.name === (AssistToolNameENUM.RUN_FLOW as string) || tu.name === (AssistToolNameENUM.RUN_FLOW_BY_ID as string)) && (parsed as { mode?: string }).mode !== 'prod' && answer !== 'declined') {
        const caps = autonomyCaps;
        const assessment = assessSelfDrivenRuns(history, blocks, Date.now());
        if (isOverAutonomyCap(assessment, caps)) {
          const message = `Reached ${reachedLimit(assessment, caps)} for this debugging loop without a passing run. Stop here: summarize what you changed, what still fails, and ask the user how to proceed.`;
          return failed('autonomy_cap_reached', message);
        }
      }

      // ─── Consequence confirmation gate ──────────────────────────────────────
      // Placed AFTER input parse (so consequenceFor/confirmationSummary see the
      // typed args) and BEFORE invoke. A tool is consequential when
      // consequenceFor(args, ctx) (or the static `consequence`) resolves to 'confirm'.
      // A call that was asked about stays one, whatever the flow holds by now: the answer counts.
      const consequence = answer !== undefined ? 'confirm' : tool.consequenceFor ? await tool.consequenceFor(parsed, ctx) : tool.consequence;
      // B1: under an active autonomous-fix consent, a propose_flow_fix whose changes
      // are all safe `set_field` edits skips the per-fix confirmation card and applies
      // directly. Any other tool, any non-set_field change, or no active consent →
      // the normal confirmation gate still runs.
      const autoApplyFix =
        // PROPOSE_FLOW_FIX is a FLOW-only tool, so workingFlowData is always
        // present when this evaluates to true; the explicit guard keeps the
        // fix-helper calls type-safe now that workingFlowData is optional (ORG).
        workingFlowData !== undefined &&
        tu.name === (AssistToolNameENUM.PROPOSE_FLOW_FIX as string) &&
        isAutonomousFixConsentActive(history, blocks) &&
        isSafeAutoApplyFix(parsed) &&
        // LOW-1: a fix that rebinds a CONNECTOR_INSTANCE input is NOT auto-applied
        // — it still applies, but via the confirmation card. Silently repointing a
        // flow's connector under a blanket "fix this flow" consent is a semantic
        // change the user should see (the value is a non-secret org-owned UUID, so
        // this is about intent, not secret exposure).
        !fixRebindsConnectorInstance(parsed, workingFlowData, ctx.services.components) &&
        // svc-05-F2: also exclude auto-apply for changes targeting SECRET /
        // SECRET_FILE inputs so the stated 'non-secret fields only' contract
        // actually matches what the code enforces.
        !fixTargetsSecretField(parsed, workingFlowData, ctx.services.components);
      if (consequence === 'confirm' && !autoApplyFix) {
        const confirms = await tool.confirmsVersionOf?.(parsed, ctx);
        // Before the card reads their names, so a change in between is one after the question.
        const used = answer === 'declined' ? undefined : await tool.confirmsConnections?.(parsed, ctx);
        const connections = used?.length ? await this.connectorInstanceService.fingerprintOf(orgId, used) : undefined;
        if (answer === undefined) {
          // First time we see this consequential call this conversation: suspend
          // with a confirmation-required block instead of invoking. Mirrors the
          // form-deferral suspend — the caller finalizes + returns.
          // SVC-SEC-172: prefer the async resolver (org by-id / delete tools resolve the
          // target's real name server-side before the card is built); fall back to the sync
          // summary, then to a bare title.
          const summary = tool.resolveConfirmationSummary ? await tool.resolveConfirmationSummary(parsed, ctx) : tool.confirmationSummary ? tool.confirmationSummary(parsed, ctx) : { title: tu.name, detail: '' };
          const question: ConfirmationQuestion = { kind: 'confirmation-required', callId: tu.id, toolName: tu.name, summary, askedAt: new Date().toISOString() };
          // For the draft of the FLOW surface onSuspendPersist corrects it, after the save.
          if (confirms) question.flowVersionId = confirms.flowVersionId !== undefined ? confirms.flowVersionId : ((await this.flowsService.currentVersion(orgId, confirms.flowId, confirms.which))?.flowVersionId ?? null);
          if (confirms?.which === 'draft') question.isAboutDraft = true;
          if (connections) question.connections = connections;
          blocks.push(question);
          this.stream.emitConfirmationRequired(sink, assistantMessageId, tu.id, tu.name, summary);
          return { kind: 'suspend' };
        }
        if (answer === 'declined') {
          // The user cancelled: DO NOT invoke. Feed the model a { declined: true }
          // tool_result so it can acknowledge and move on. (Same callId so the
          // tool_use ⇄ tool_result pairing across the suspend turn is satisfied.)
          const declined = { declined: true };
          blocks.push({ kind: 'tool-result', callId: tu.id, result: declined });
          this.stream.emitToolResult(sink, assistantMessageId, tu.id, declined);
          return { kind: 'result', content: JSON.stringify(declined) };
        }
        // answer === 'confirmed' → fall through and invoke exactly once below.
        if (confirms) ctx.confirmedVersionId = await this.versionOfYes(orgId, confirms, history, tu.id);
        const asked = this.questionOf(history, tu.id)?.connections;
        if (asked !== undefined && asked !== connections) throw connectionChangedSinceQuestion();
      }

      let result = await tool.handler(parsed, ctx);
      // Validate the handler's return shape against the tool's outputSchema.
      // On parse failure, surface a tool_error (keeps the turn alive) and
      // skip emitting a malformed tool-result to Anthropic.
      if (tool.outputSchema && !isDeferredResult(result)) {
        const parsed2 = tool.outputSchema.safeParse(result);
        if (!parsed2.success) {
          // Redact once: a schema-validation message can echo a secret-shaped
          // value from the tool's own output. Scrubbing here covers the `error`
          // block, the emitError SSE event, and the tool-result payload.
          const errMsg = redactSecretsFromText(`outputSchema validation failed for ${tu.name}: ${parsed2.error.message}`);
          this.logger.warn(errMsg, { toolName: tu.name });
          blocks.push({ kind: 'error', code: 'tool_output_invalid', message: errMsg });
          this.stream.emitError(sink, assistantMessageId, 'tool_output_invalid', errMsg);
          return failed('tool_output_invalid', errMsg);
        }
        result = parsed2.data;
      }
      if (isDeferredResult(result)) {
        // request_user_input — pause the conversation. Persist a
        // form-prompt block reflecting the parsed form descriptor so
        // re-loading the conversation surfaces the form again.
        const form = parsed as AssistFormDescriptor;
        const question: AssistMessageBlock & { askedAt: string } = {
          kind: 'form-prompt',
          askedAt: new Date().toISOString(),
          callId: result.callId,
          form: {
            title: form.title,
            description: form.description,
            submitLabel: form.submitLabel,
            vendor: form.vendor,
            fields: form.fields,
          },
        };
        blocks.push(question);
        return { kind: 'suspend' };
      }
      // Defense-in-depth (P0.1): a tool handler can return data that
      // contains secret-shaped values (e.g. a connector returning its
      // resolved credentials). Redact before SSE emit and DB persist so
      // secrets never reach the browser or the conversation DB.
      // The unredacted `result` is still passed to toolResults below so
      // Anthropic's next turn receives the real data.
      //
      // Round-4 Task 1 (forensics finding A): tool RESULTS that are schema
      // METADATA by construction (field names/types/labels — never live secret
      // values) and whose purpose is defeated by key-name redaction:
      // CredentialFieldDTO's identifier property is literally named `key`, which
      // collides with SENSITIVE_KEY_SEGMENTS. Scoped by tool name — never add a
      // tool here whose result can echo user-supplied or vault-derived VALUES.
      const redactedResult = REDACTION_EXEMPT_TOOL_RESULTS.has(tu.name as AssistToolNameENUM) ? result : hideSecretsInValue(result);
      blocks.push({ kind: 'tool-result', callId: tu.id, result: redactedResult });
      this.stream.emitToolResult(sink, assistantMessageId, tu.id, redactedResult);
      // Mutation tools changed `workingFlowData` — push the new graph to
      // the canvas via SSE so the user sees per-tool updates accumulate
      // live. Snapshot is JSON-cloned so subsequent in-place mutations on
      // workingFlowData don't retroactively edit the SSE payload buffered
      // for slow consumers.
      // workingFlowData is always present for FLOW turns; mutation tools never
      // surface on the ORG surface (which has no working graph), so the guard
      // also protects the org path's undefined working graph.
      if (workingFlowData && MUTATION_TOOL_NAMES.has(tu.name as AssistToolNameENUM)) {
        const snapshot = JSON.parse(JSON.stringify(workingFlowData)) as FlowGraph;
        this.stream.emitFlowSnapshot(sink, assistantMessageId, snapshot);
        onFlowShown?.(snapshot);
      }
      return { kind: 'result', content: JSON.stringify(redactedResult) };
    } catch (e) {
      // ZodError's raw .message is a JSON-stringified issues array — useful
      // for code, useless for the model. Reformat as one human/model-
      // readable line per issue so the actionable refinement messages
      // (e.g. "malformed UUID — copy-paste...") aren't buried. Bug #8.
      // Redact the shared message once so BOTH the browser-facing `error` block
      // and the tool-result payload (via toToolFailure) are scrubbed of any secret
      // a thrown handler error / ZodError echoed inline.
      const message = redactSecretsFromText(e instanceof z.ZodError ? formatZodIssuesForModel(e) : (e as Error).message);
      blocks.push({ kind: 'error', code: 'tool_error', message });
      return failed('tool_error', message);
    }
  }

  /**
   * Type guard: is a formSubmission `values` payload a confirmation submission
   * (`{ __confirmation: true, confirmed }`) rather than a regular field-value map?
   * The `__confirmation` discriminant is added by the web confirmation card; the
   * shared-dto `AssistConfirmationSubmission` type carries it.
   */
  private isConfirmationSubmission(values: unknown): values is AssistConfirmationSubmission {
    return typeof values === 'object' && values !== null && (values as { __confirmation?: unknown }).__confirmation === true;
  }

  /**
   * Resolve the prior confirmation decision for a suspended consequential call
   * from the persisted conversation history. Returns:
   *   - undefined: no confirmation submission exists yet → the call must suspend.
   *   - 'confirmed': the user approved → the call must invoke exactly once.
   *   - 'declined': the user cancelled → the call must NOT invoke.
   * The confirmation is stored as a TOOL-role `form-submission` block whose
   * `values` is an `AssistConfirmationSubmission` (reusing the resume machinery).
   */
  private confirmationStatus(history: AssistMessage[], callId: string): 'confirmed' | 'declined' | undefined {
    for (const m of history) {
      if (m.role !== AssistMessageRoleENUM.TOOL) continue;
      for (const b of m.blocks) {
        if (b.kind === 'form-submission' && b.callId === callId && this.isConfirmationSubmission(b.values)) {
          return b.values.confirmed ? 'confirmed' : 'declined';
        }
      }
    }
    return undefined;
  }

  private questionOf(history: AssistMessage[], callId: string): ConfirmationQuestion | undefined {
    return history.flatMap((m) => m.blocks).find((b): b is ConfirmationQuestion => b.kind === 'confirmation-required' && b.callId === callId);
  }

  /**
   * The version that a yes is for: the draft or the live version as it is now, if it is still the flow that the question was
   * about. Otherwise it throws, for nobody was asked about the change (svc-955-06). A step that was only moved does not
   * count. Undefined for a question that was stored without a version.
   */
  private async versionOfYes(orgId: string, { flowId, which, forTest }: ConfirmedVersion, history: AssistMessage[], callId: string): Promise<string | undefined> {
    const asked = this.questionOf(history, callId)?.flowVersionId;
    if (asked === undefined) return undefined;
    const now = await this.flowsService.currentVersion(orgId, flowId, which);
    if (!now) return undefined;
    if (now.flowVersionId !== asked) {
      const before = asked && (await this.flowsService.graphOfVersion(orgId, flowId, asked));
      if (!before || !isSameFlow(before, now.graph)) throw flowChangedSinceQuestion({ which, forTest });
    }
    return now.flowVersionId;
  }

  /**
   * Reconstruct a suspended consequential tool call from the persisted
   * `tool-call` block matching `callId`. Used on confirmation resume to
   * re-dispatch the originally-requested tool. `args` is the persisted (possibly
   * redacted) input — consequential run tools carry no secret-shaped args, and
   * secret values travel as `{ variableName }` refs which redaction leaves
   * untouched, so the reconstructed input is faithful for these tools.
   */
  private findSuspendedToolCall(history: AssistMessage[], callId: string): { id: string; name: string; input: unknown } | undefined {
    for (const m of history) {
      if (m.role !== AssistMessageRoleENUM.ASSISTANT) continue;
      for (const b of m.blocks) {
        if (b.kind === 'tool-call' && b.callId === callId) {
          return { id: b.callId, name: b.toolName, input: b.args };
        }
      }
    }
    return undefined;
  }

  // ─── helpers ─────────────────────────────────────────────────────────────────

  private async getOrCreateActive(orgId: string, flowId: string, actorUserId: string): Promise<AssistConversation> {
    // Writer (NOT read replica): this read gates the uniqueness-constrained
    // INSERT in createConversation against the partial unique index
    // (organizationId, flowId) WHERE archived=false. Under replica lag two
    // concurrent sendUserMessage/greet callers would both miss the active row
    // → both INSERT → 23505 → uncaught 500. Same constrained-insert gate as
    // reset() at L186 (see its comment); Hard Rule 1's "replica for pre-write
    // reads" exception applies only when the read does NOT gate such an INSERT.
    const existing = await this.convRepo.findOne({
      where: { organizationId: orgId, flowId, archived: false },
    });
    if (existing) return existing;
    return this.createConversation(orgId, flowId, actorUserId);
  }

  private async createConversation(orgId: string, flowId: string, actorUserId: string): Promise<AssistConversation> {
    let created: AssistConversation;
    try {
      created = await this.convRepo.save({
        id: uuidv7(),
        organizationId: orgId,
        flowId,
        createdByUserId: actorUserId,
        greeted: false,
        archived: false,
      } as AssistConversation);
    } catch (e) {
      // Another request created the active conversation at the same moment: that one is ours too.
      if ((e as { code?: string }).code !== '23505') throw e;
      const other = await this.convRepo.findOne({ where: { organizationId: orgId, flowId, archived: false } });
      if (!other) throw e;
      return other;
    }
    this.events.emit(ASSIST_EVENTS.CONVERSATION_CREATED, {
      conversationId: created.id,
      organizationId: orgId,
      flowId,
      actorUserId,
    });
    return created;
  }

  /**
   * O4 — ORG analogue of createConversation. Inserts a kind=ORG conversation
   * owned by `actorUserId` with flowId=null. Mirrors createConversation's
   * field/save style and emits CONVERSATION_CREATED (no flowId). `title` is the
   * creation-time fallback label (truncated first user message); the LLM title
   * call (OrgConversationTitleService) overwrites it best-effort, mid-turn.
   */
  private async createOrgConversation(orgId: string, actorUserId: string, title: string): Promise<AssistConversation> {
    const saved = await this.convRepo.save({
      id: uuidv7(),
      organizationId: orgId,
      ownerUserId: actorUserId,
      createdByUserId: actorUserId,
      kind: AssistConversationKindENUM.ORG,
      flowId: null,
      greeted: false,
      archived: false,
      title,
    } as Partial<AssistConversation>);
    const created = saved;
    this.events.emit(ASSIST_EVENTS.CONVERSATION_CREATED, {
      conversationId: created.id,
      organizationId: orgId,
      actorUserId,
    });
    return created;
  }

  private composeGreeting(templateContext: string): string {
    if (templateContext) {
      return `Hi! I see you started from a template:\n\n${templateContext}\n\nWhat would you like to change first? When you're happy with the flow, click Run to test it.`;
    }
    return `Hi! I'm Assist. Tell me what you want to build and I'll help wire it up. When you're ready, click Run to test the flow.`;
  }

  /** Creation-time fallback so history rows are never untitled. */
  private fallbackTitleFromText(text: string): string {
    const t = text.replace(/\s+/g, ' ').trim();
    return t.length > 60 ? `${t.slice(0, 57)}…` : t;
  }

  private toConversationDTO(c: AssistConversation, messages: AssistMessage[]): AssistConversationDTO {
    return {
      id: c.id,
      organizationId: c.organizationId,
      kind: c.kind,
      title: c.title,
      flowId: c.flowId,
      ownerUserId: c.ownerUserId,
      createdByUserId: c.createdByUserId,
      greeted: c.greeted,
      archived: c.archived,
      createdAt: c.createdAt instanceof Date ? c.createdAt.toISOString() : String(c.createdAt),
      updatedAt: c.updatedAt instanceof Date ? c.updatedAt.toISOString() : String(c.updatedAt),
      messages: messages.map((m) => this.toMessageDTO(m)),
    };
  }

  private toMessageDTO(m: AssistMessage): AssistMessageDTO {
    return {
      id: m.id,
      conversationId: m.conversationId,
      organizationId: m.organizationId,
      role: m.role,
      blocks: m.blocks,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheCreationTokens: m.cacheCreationTokens,
      cacheReadTokens: m.cacheReadTokens,
      costUsd: m.costUsd,
      modelId: m.modelId,
      createdAt: m.createdAt instanceof Date ? m.createdAt.toISOString() : String(m.createdAt),
    };
  }

  // ─── sendUserMessage helpers ─────────────────────────────────────────────────

  private async finalizeAssistantMessage(
    messageId: string,
    orgId: string,
    actorUserId: string,
    blocks: AssistMessageBlock[],
    inputTokens: number,
    outputTokens: number,
    cacheCreationTokens: number,
    cacheReadTokens: number,
    modelId: string,
    source: 'user' | 'org' | 'platform',
    sink: SseSink,
    failed = false,
  ): Promise<void> {
    let cost: { costUsd: string };
    if (this.cost.isKnownModel(modelId)) {
      cost = this.cost.calculate({ modelId, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens });
    } else {
      recordPricingMiss(this.logger, 'assist_turn', modelId);
      cost = { costUsd: '0.000000' };
    }
    this.logger.log(`finalizeAssistantMessage: messageId=${messageId} source=${source} inputTokens=${inputTokens} outputTokens=${outputTokens} costUsd=${cost.costUsd}`);
    // SVC-SEC-136: the dispatch loop redacts tool-call args (hideSecretsInToolArgs) and tool
    // results, but the model's OWN free-text blocks had no backstop — a model that read a
    // raw tool result (e.g. get_vertex_output on a run whose output echoed an OAuth token)
    // could restate that secret in its prose, which was then persisted verbatim to
    // assist_messages. Every text block is written without its credentials, by the rule for what
    // a model has written, which leaves ids alone (svc-1017-02). A new
    // array is built so the caller's `blocks` reference is not mutated; non-text blocks
    // (tool-call args already redacted, tool-result, form-prompt) pass through untouched.
    const persistedBlocks = blocks.map((b) => (b.kind === 'text' ? { ...b, text: hideInAnswer(b.text) } : b));
    // Org-scope the predicate so the dev-only MissingOrgFilterGuard accepts
    // the UPDATE. Direct UpdateQueryBuilder calls (unlike `save()`) bypass
    // the EntityPersistExecutor exemption in the guard.
    await this.msgRepo.update(
      { id: messageId, organizationId: orgId },
      {
        blocks: persistedBlocks as never,
        inputTokens,
        outputTokens,
        cacheCreationTokens,
        cacheReadTokens,
        costUsd: cost.costUsd,
        modelId,
      },
    );
    this.stream.emitUsage(sink, messageId, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens, cost.costUsd, modelId);
    this.events.emit(ASSIST_EVENTS.MESSAGE_COMPLETED, {
      messageId,
      organizationId: orgId,
      actorUserId,
      inputTokens,
      outputTokens,
      costUsd: cost.costUsd,
      modelId,
      source,
    });
    // A turn that failed ends with the error, which the controller sends: `done` closes the stream before it (svc-939-01).
    if (!failed) this.stream.emitDone(sink, messageId);
  }

  /**
   * SVC-SEC-054 ruling #18 — classify a pre-turn gate throw into the in-stream
   * error the user actually sees, or `null` for anything that is not a budget
   * denial (which the caller rethrows).
   *
   * The two codes are the user-facing half of "degradation-deny must be
   * distinguishable from over-cap-deny". `BUDGET_EXCEEDED` means the org's
   * money ran out and the user must do something about it; `BUDGET_CHECK_UNAVAILABLE`
   * means OUR billing dependency is down and the user should just retry. Web
   * renders each from the code, so the code — not the prose — is the contract.
   *
   * The ordering is load-bearing: `BudgetGateUnavailableException` is checked
   * first and is deliberately not a subclass of `BudgetExceededException`, so
   * neither can ever be silently absorbed by the other's branch.
   */
  private budgetDenialFor(e: unknown): { code: string; message: string } | null {
    if (e instanceof BudgetGateUnavailableException) {
      return { code: BUDGET_CHECK_UNAVAILABLE_CODE, message: 'Billing service is temporarily unavailable — assistant paused. Please try again in a moment.' };
    }
    if (e instanceof BudgetExceededException) {
      const errBody = e.getResponse() as { blockedBy?: string; message?: string; requiredCredits?: string };
      if (errBody.requiredCredits) {
        return { code: 'BUDGET_EXCEEDED', message: `${errBody.message ?? 'Not enough credits'} — assistant paused. A smaller model needs fewer credits: choose one in the assistant settings, or add credits.` };
      }
      // F2 review: the raw blockedBy enum reads poorly for BILLING
      // ("BILLING cap reached — assistant paused."). Prefer the richer human
      // message BudgetGate already built (e.g. "Subscription inactive — billing
      // period ended"), falling back to the old enum-based template only if the
      // exception body carries no message.
      return { code: 'BUDGET_EXCEEDED', message: errBody.message ? `${errBody.message} — assistant paused.` : `${errBody.blockedBy ?? 'Budget'} cap reached — assistant paused.` };
    }
    return null;
  }

  /**
   * Holds credits for what the turn has spent so far and for one more response, as far as
   * the holds it has do not cover that. Takes none when the model has no price: the
   * read-only credits gate still runs, and token-svc prices the event.
   *
   * A hold is headroom, never the charge: token-svc prices the real spend from the token
   * counts on the usage POST (zero for a BYO event, which it always waives). Each hold is
   * an addition, so nobody can take the credits between an old one and a larger new one.
   */
  private async holdCreditsFor(orgId: string, modelId: string, holds: TurnSpendHolds, spent: LlmUsageTotals | null, onDegraded: DegradedPosture): Promise<void> {
    if (!this.cost.isKnownModel(modelId)) {
      if (!spent) recordPricingMiss(this.logger, 'assist_turn_estimate', modelId);
      return;
    }
    const cents = (usage: LlmUsageTotals) => Number(this.cost.calculate({ modelId, ...usage }).costUsd) * 100;
    const next = cents({ inputTokens: HOLD_INPUT_TOKENS_PER_REQUEST, outputTokens: HOLD_OUTPUT_TOKENS_PER_REQUEST, cacheCreationTokens: 0, cacheReadTokens: 0 });
    const missing = Math.ceil((spent ? cents(spent) : 0) + next - holds.heldCents);
    if (missing <= 0) return;
    const { reservationId } = await this.budgetGate.reserveCreditsForPlatformCost(orgId, String(missing), onDegraded);
    if (!reservationId) return;
    holds.heldCents += missing;
    // If this server dies, so does the turn, and token-svc's max-hold TTL reclaims the hold.
    holds.credits.push(this.creditHeartbeat.start(orgId, reservationId));
  }

  private async persistMessage(conversationId: string, orgId: string, actorUserId: string, role: AssistMessageRoleENUM, blocks: AssistMessageBlock[]): Promise<AssistMessage> {
    return this.announceMessage(await this.msgRepo.save(this.messageRow(conversationId, orgId, role, blocks)), actorUserId);
  }

  /**
   * Stores the answer to a form or confirmation, once. Without this a repeated
   * confirmation (a second tab, a client that sends a turn again) ran the confirmed
   * tool again: a second production run. The conversation row is the lock, so of two
   * answers that arrive together one waits and then finds the other. Read on the
   * writer: the replica may not have the first answer yet.
   */
  private async persistAnswer(conversationId: string, orgId: string, actorUserId: string, answer: Extract<AssistMessageBlock, { kind: 'form-submission' }>): Promise<AssistMessage> {
    const saved = await this.convRepo.manager.transaction(async (m) => {
      await m.getRepository(AssistConversation).findOne({ where: { id: conversationId, organizationId: orgId }, select: { id: true }, lock: { mode: 'pessimistic_write' } });
      const messages = m.getRepository(AssistMessage);
      const answers = await messages.find({ where: { conversationId, organizationId: orgId, role: AssistMessageRoleENUM.TOOL }, select: { id: true, blocks: true } });
      if (answers.some((a) => a.blocks.some((b) => b.kind === 'form-submission' && b.callId === answer.callId))) {
        throw new ConflictException({ code: 'already_answered', message: 'This question has been answered already.' });
      }
      return messages.save(this.messageRow(conversationId, orgId, AssistMessageRoleENUM.TOOL, [answer]));
    });
    return this.announceMessage(saved, actorUserId);
  }

  private messageRow(conversationId: string, orgId: string, role: AssistMessageRoleENUM, blocks: AssistMessageBlock[]): AssistMessage {
    return {
      id: uuidv7(),
      conversationId,
      organizationId: orgId,
      role,
      blocks,
      inputTokens: null,
      outputTokens: null,
      cacheCreationTokens: null,
      cacheReadTokens: null,
      costUsd: null,
      modelId: null,
    } as Partial<AssistMessage> as AssistMessage;
  }

  private announceMessage(m: AssistMessage, actorUserId: string): AssistMessage {
    this.events.emit(ASSIST_EVENTS.MESSAGE_CREATED, {
      messageId: m.id,
      conversationId: m.conversationId,
      role: m.role,
      organizationId: m.organizationId,
      actorUserId,
    });
    return m;
  }

  private toNeutralMessages(rows: AssistMessage[]): LlmMessage[] {
    // A single ASSISTANT row carries the whole dispatch-loop trace for one turn —
    // interleaved text / tool-call / tool-result blocks — split into the neutral
    // alternating shape (assistant: [text, tool_use] then user: [tool_result]).
    // The adapter serializes this to each vendor's wire format (and, for Anthropic,
    // applies the tool_use/tool_result pairing repair).
    const out: LlmMessage[] = [];

    // #9: a request_user_input form uses its own uuid as the form callId, distinct
    // from the request_user_input tool_use id. Tools run in the order they were
    // called, and a row holds all calls of a response before their results, so a
    // form-prompt belongs to the first request_user_input call still without a
    // result; replaying the form-submission's tool_result under that id
    // (TOOL-row branch) pairs it correctly.
    const formCallIdToToolUseId = new Map<string, string>();
    for (const r of rows) {
      if (r.role !== AssistMessageRoleENUM.ASSISTANT) continue;
      const openFormCalls = new Set<string>();
      for (const b of r.blocks) {
        if (b.kind === 'tool-call' && b.toolName === AssistToolNameENUM.REQUEST_USER_INPUT) openFormCalls.add(b.callId);
        else if (b.kind === 'tool-result') openFormCalls.delete(b.callId);
        else if (b.kind === 'form-prompt') {
          const [toolUseId] = openFormCalls;
          if (toolUseId !== undefined) formCallIdToToolUseId.set(b.callId, toolUseId);
        }
      }
    }

    // What the turn before did not save. It goes with the next user message, behind the results of its tools.
    let notSaved: string | undefined;
    const takeNote = (): LlmBlock[] => {
      const note: LlmBlock[] = notSaved ? [{ kind: 'text', text: notSaved }] : [];
      notSaved = undefined;
      return note;
    };
    for (const r of rows) {
      if (r.role === AssistMessageRoleENUM.USER) {
        // svc-04-F8: concatenate ALL text blocks (future multi-block user messages).
        const textContent = r.blocks
          .filter((b) => b.kind === 'text')
          .map((b) => (b as { text: string }).text)
          .join('\n');
        out.push({ role: 'user', content: [...takeNote(), { kind: 'text', text: textContent }] });
        continue;
      }
      if (r.role === AssistMessageRoleENUM.ASSISTANT) {
        notSaved = this.notSavedNote(r.blocks) ?? notSaved;
        let assistantBuf: LlmBlock[] = [];
        let toolResultBuf: LlmBlock[] = [];
        const flushAssistant = (): void => {
          if (assistantBuf.length === 0) return;
          out.push({ role: 'assistant', content: assistantBuf });
          assistantBuf = [];
        };
        const flushToolResults = (): void => {
          if (toolResultBuf.length === 0) return;
          out.push({ role: 'user', content: toolResultBuf });
          toolResultBuf = [];
        };
        for (const b of r.blocks) {
          if (b.kind === 'text') {
            flushToolResults();
            assistantBuf.push({ kind: 'text', text: b.text });
          } else if (b.kind === 'tool-call') {
            flushToolResults();
            assistantBuf.push({ kind: 'tool_use', id: b.callId, name: b.toolName, input: b.args });
          } else if (b.kind === 'tool-result') {
            flushAssistant();
            toolResultBuf.push({
              kind: 'tool_result',
              toolUseId: b.callId,
              content: JSON.stringify(b.result),
              ...(b.isError === true ? { isError: true } : {}),
            });
          }
          // form-prompt / form-submission / error: skipped — not part of the LLM
          // contract (dispatch error paths persist a synthesized tool-result so
          // replay still satisfies the pairing rule). Same policy as before.
        }
        flushAssistant();
        flushToolResults();
        continue;
      }
      if (r.role === AssistMessageRoleENUM.TOOL) {
        const content: LlmBlock[] = [];
        for (const b of r.blocks) {
          if (b.kind === 'tool-result')
            content.push({
              kind: 'tool_result',
              toolUseId: b.callId,
              content: JSON.stringify(b.result),
              ...(b.isError === true ? { isError: true } : {}),
            });
          else if (b.kind === 'form-submission') {
            // A confirmation submission is NOT a tool_result — the suspended tool is
            // re-dispatched in the confirmation-resume pre-step and produces the REAL
            // tool_result there. Skip (replaying it would double-pair the tool_use).
            if (this.isConfirmationSubmission(b.values)) continue;
            content.push({
              kind: 'tool_result',
              // #9: pair with the request_user_input tool_use, not the form's uuid.
              toolUseId: formCallIdToToolUseId.get(b.callId) ?? b.callId,
              content: JSON.stringify(b.values),
            });
          }
        }
        // ASMISC-14: skip a TOOL row that yields empty content (else an empty user
        // message 400s and wedges the conversation until reset).
        if (content.length > 0) out.push({ role: 'user', content: [...content, ...takeNote()] });
        continue;
      }
      out.push({ role: 'user', content: [{ kind: 'text', text: '' }] });
    }
    return out;
  }

  private buildNeutralToolsManifest(surface: AssistSurface): LlmToolDef[] {
    const cached = this.toolsManifestCache.get(surface);
    if (cached) return cached;
    const manifest = offeredAssistTools()
      .filter((t) => t.surfaces.includes(surface))
      .map((t: AssistToolDefinition) => ({
        name: t.name,
        description: t.description,
        parametersJsonSchema: this.zodToJsonSchema(t.inputSchema) as Record<string, unknown>,
      }));
    this.toolsManifestCache.set(surface, manifest);
    return manifest;
  }

  // Zod v4 ships its own JSON Schema converter; the older `zod-to-json-schema`
  // package only knows about Zod v3 schemas and silently returns an empty
  // `{ "$schema": ... }` object for v4 inputs. Anthropic then rejects the
  // tools manifest with `tools.0.custom.input_schema.type: Field required`.
  private zodToJsonSchema(schema: unknown): unknown {
    try {
      return z.toJSONSchema(schema as z.ZodType);
    } catch (e) {
      this.logger.warn(`zodToJsonSchema failed: ${(e as Error).message}`);
      return { type: 'object' };
    }
  }

  private buildToolContext(
    orgId: string,
    actorUserId: string,
    flowId: string | undefined,
    conversationId: string,
    messageId: string,
    workingFlowData: AssistToolWorkingFlowData | undefined,
    sink: SseSink,
    autonomyCaps: AssistAutonomyCaps,
    signal: AbortSignal,
    saveWorkingFlow: AssistToolContext['saveWorkingFlow'],
    actorPerms: UserPermissionEntryDTO[],
  ): AssistToolContext {
    return {
      organizationId: orgId,
      actorUserId,
      flowId,
      conversationId,
      messageId,
      workingFlowData,
      autonomyCaps,
      signal,
      saveWorkingFlow,
      maySendSecret: async (variableName) => this.actorHolds(actorPerms, orgId, [PermissionENUM.SECRET_MANAGE]) || (await hasEntered(this.msgRepo.manager, { organizationId: orgId, conversationId, userId: actorUserId }, variableName)),
      emit: (e: AssistStreamEvent) => sink.emit(e),
      services: {
        components: this.componentsService,
        flows: this.flowsService,
        templates: this.templatesService,
        secretRefs: this.secretRefsService,
        componentAiMetadata: this.componentAiMetadataService,
        connectorInstances: this.connectorInstanceService,
        connectorRegistry: this.connectorRegistry,
        runsEnqueue: this.runsEnqueue,
        runsQuery: this.runsQuery,
        runsRerun: this.runsRerun,
        runsCancel: this.runsCancel,
        runInspector: this.runInspector,
      },
    };
  }

  /**
   * Defense-in-depth: the frontend already replaces secret-kind values with
   * `{ variableName }`, so a raw secret-shaped string arriving here is a
   * security violation. We replace such a value with `[REDACTED]` so it never
   * lands in the persisted block or the SSE echo.
   *
   * ASMISC-15: redaction is FIELD-KIND-AWARE, not a blanket length threshold.
   * A value is redacted when EITHER:
   *   - the form descriptor declares the field `kind: 'secret'` (regardless of
   *     length) — the authoritative signal that this is a credential field, OR
   *   - the value looks like a credential, judged with the name of the field
   *     (`hideSecretsInValue`) — a
   *     defense-in-depth backstop for a misbehaving client that submits a
   *     secret-shaped value for a non-secret field.
   * Long-but-non-secret free-text answers (e.g. a 40-char Slack channel name)
   * now survive unredacted, fixing the prior 32-char over-redaction.
   *
   * `secretFieldNames` is the set of field names the form-prompt descriptor
   * marked `kind: 'secret'`; an empty set (descriptor not found) falls back to
   * pattern-only redaction so we still never persist a recognisable secret.
   */
  private redactSecretValues(values: AssistFormSubmissionValues, secretFieldNames: ReadonlySet<string>): AssistFormSubmissionValues {
    const out: AssistFormSubmissionValues = {};
    for (const [k, v] of Object.entries(values)) {
      if (secretFieldNames.has(k)) {
        // svc-04-F2: for secret-kind fields, the ONLY legitimate non-string value
        // is a `{variableName: 'KF_VAR_...'}` reference — the canonical form
        // the frontend uses when a user selects an existing variable.
        // Everything else must be redacted:
        //   - any string value (raw or not — the field is declared secret so always redact)
        //   - any non-variableName-ref object (potential raw nested credential)
        if (isVariableNameRef(v)) {
          out[k] = v; // legitimate variable reference — preserve
        } else if (typeof v === 'object' && v !== null) {
          // Non-variableName-ref object under a secret key: deep-scan and redact.
          // An out-of-spec client submitting `{raw:'sk_live_...'}` lands here.
          // The result is a redacted structure
          // but we unconditionally sentinel the whole thing for safety since
          // AssistFormSubmissionValue only allows string | number | boolean | {variableName}.
          out[k] = SECRET_REDACTION_SENTINEL;
        } else {
          // String or other primitive under a secret key: always redact.
          out[k] = SECRET_REDACTION_SENTINEL;
        }
      } else {
        out[k] = hideSecretsInValue(v, k) as typeof v;
      }
    }
    return out;
  }

  /**
   * ASMISC-15: resolve the set of `kind: 'secret'` field names from the
   * form-prompt block matching `callId` in the conversation's persisted
   * messages. Used to drive field-kind-aware redaction. Reads the replica
   * (read-only lookup, no constrained insert) and returns an empty set when the
   * descriptor can't be found — the caller then falls back to pattern-only
   * redaction.
   */
  private async loadSecretFieldNames(conversationId: string, orgId: string, callId: string): Promise<ReadonlySet<string>> {
    const messages = await this.msgRepoRead.find({
      where: { conversationId, organizationId: orgId },
    });
    for (const m of messages) {
      for (const b of m.blocks) {
        if (b.kind === 'form-prompt' && b.callId === callId) {
          return new Set(b.form.fields.filter((f) => f.kind === 'secret').map((f) => f.name));
        }
      }
    }
    return new Set<string>();
  }

  /**
   * Returns true when `actorPerms` satisfies ALL of the `required` permissions
   * in the scope of `orgId`. An empty `required` array always returns true.
   * Delegates to `evaluateUserPermissions` so the SUPER_ADMIN wildcard and
   * WILDCARD_EXEMPT_PERMISSIONS semantics are honored identically to the REST guard.
   */
  private actorHolds(actorPerms: UserPermissionEntryDTO[], orgId: string, required: PermissionENUM[]): boolean {
    if (required.length === 0) return true;
    // `sub` is unused by evaluateUserPermissions' requireAll path, but pass a
    // named sentinel (not '') so any future use of the field is greppable and
    // unambiguous about its origin (the in-dispatcher tool RBAC gate).
    return evaluateUserPermissions({ sub: 'assist-tool-gate', userPermissions: actorPerms }, orgId, { requireAll: required });
  }

  private testProvider?: LlmProvider;

  /** Test seam — inject a fake LlmProvider. NEVER call from production paths. */
  public setProviderForTest(p: LlmProvider): void {
    this.testProvider = p;
  }

  private async buildProvider(resolved: { provider: AssistProviderENUM; apiKey: string; baseUrl: string | null }): Promise<LlmProvider> {
    // Select + construct the vendor provider (Anthropic / Ollama / OpenAI) from the
    // resolved config. SSRF gating of an admin/user-supplied baseUrl lives in
    // buildLlmProvider -> buildApiKeyClient's resolveAndValidatePinnedTarget call
    // (provider.factory.ts, SVC-SEC-048 pinned fetch — strict in cloud, dev
    // carve-out for local Ollama). Provider selection makes org-BYO OpenAI
    // actually run.
    //
    // maxRetries=0: every turn on this provider is metered (recordAssistUsage),
    // so an SDK auto-retry after the request reached the provider would
    // double-generate on the provider's bill. The per-turn dispatch loop owns
    // the real retry policy. See METERED_LLM_MAX_RETRIES.
    return this.testProvider ?? buildLlmProvider({ provider: resolved.provider, credential: apiKeyCredential(resolved.apiKey, resolved.baseUrl) }, { maxRetries: METERED_LLM_MAX_RETRIES });
  }

  private async resolveOrThrow(orgId: string, userId: string): Promise<{ provider: AssistProviderENUM; modelId: string; apiKey: string; baseUrl: string | null; source: 'user' | 'org' | 'platform' }> {
    const r = await this.assistUserConfig.resolveForUser(orgId, userId);
    if (r.status === 'DISABLED') {
      this.logger.warn(`resolveOrThrow: org=${orgId} DISABLED`);
      throw new ForbiddenException({ code: 'assist_disabled', message: 'Assist is disabled for this organization.' });
    }
    if (r.status === 'NOT_CONFIGURED') {
      const code = r.reason === 'platform_key_not_set' ? 'assist_platform_not_configured' : 'assist_org_not_configured';
      this.logger.warn(`resolveOrThrow: org=${orgId} NOT_CONFIGURED reason=${r.reason}`);
      throw new ServiceUnavailableException({ code, message: 'Assist is not configured.' });
    }
    return { provider: r.provider, modelId: r.modelId, apiKey: r.apiKey, baseUrl: r.baseUrl ?? null, source: r.source };
  }

  /** Per-org autonomy-cap overrides for the current turn (B1). Undefined fields fall back to platform defaults in resolveAutonomyCaps. */
  private async loadAutonomyOverrides(orgId: string): Promise<AssistAutonomyOverrides> {
    const row = await this.orgConfigRead.findOne({ where: { organizationId: orgId } });
    return {
      maxSelfDrivenRuns: row?.autonomyMaxSelfDrivenRuns ?? undefined,
      maxLoopWallClockMs: row?.autonomyMaxLoopWallClockMs ?? undefined,
    };
  }

  /** Test seam — inject a fake AssistUserConfigService. NEVER call from production paths. */
  public setAssistUserConfigForTest(svc: AssistUserConfigService): void {
    (this as unknown as { assistUserConfig: AssistUserConfigService }).assistUserConfig = svc;
  }
}

// Render a ZodError as a model-actionable bulleted string. Default
// ZodError.message is a JSON dump that hides the custom refinement messages
// we use to tell the model HOW to fix its inputs (e.g. "copy-paste the exact
// vertexId..."). Bug #8.
export function formatZodIssuesForModel(err: z.ZodError): string {
  const lines = err.issues.map((iss) => {
    const path = iss.path.length > 0 ? iss.path.join('.') : '(root)';
    return `  - ${path}: ${iss.message}`;
  });
  return `tool input validation failed:\n${lines.join('\n')}`;
}
