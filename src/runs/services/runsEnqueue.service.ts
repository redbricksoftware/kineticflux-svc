import { MAX_RUN_ATTEMPTS } from '../dto/enqueueRun.dto.js';
import { randomUUID } from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { MASKED_SEED, type MaskedOutput } from '@kineticflux/shared-dto/runs/maskedOutputs';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import {
  COMPONENT_NODE_TYPE,
  ComponentKindENUM,
  ERROR_OUTPUT_HANDLE,
  Flow,
  FlowRun,
  FlowRunKindENUM,
  FlowVersion,
  ModelSourceENUM,
  Organization,
  RUN_QUEUE_BY_TIER,
  RunPriorityTierENUM,
  RunStatusENUM,
  RunTriggerENUM,
  computeVertexConfigHash,
} from '@kineticflux/shared-dto';
import type { ComponentManifestDTO, FlowGraph } from '@kineticflux/shared-dto';
import { TokenBudgetBlockerENUM } from '@kineticflux/shared-dto/enums/tokenBudgetBlocker.enum';
import { mapFlowDataToEngineGraph, mayMakeAgain, savedOutputsToMakeAgain } from '@kineticflux/runner/engine';
import { ALL_MANIFESTS } from '@kineticflux/runner/manifests';
import { Queue } from 'bullmq';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { memoryOnAgent } from './memoryOnAgent.js';
import { assertNotSuspended, ORG_SUSPENDED, runRefusal } from './runAdmission.js';
import { ArtifactValidationService } from '../../artifacts/services/artifact-validation.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import { BudgetExceededException } from '../../budget/exceptions/budgetExceeded.exception.js';
import { BudgetGateUnavailableException } from '../../budget/exceptions/budgetGateUnavailable.exception.js';
import { inputsKeyOf, PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { PostCommitEnqueueError } from '../exceptions/postCommitEnqueue.exception.js';
import { assertNotRerun, lockForRerun } from './rerunOnce.js';
import { RunAlreadyExistsError } from '../exceptions/runAlreadyExists.exception.js';
import { KFMetrics } from '../../shared/metrics/kfMetrics.js';
import { withDeadline } from '../../shared/withDeadline.js';
import { liveGraph } from '../../flows/liveGraph.js';
import { findFlowInputTriggerVertexId } from '../../flows/services/flowInterface.util.js';
import { deriveFlowInputSchema } from '../../flows/services/flowInterfaceSchema.util.js';
import { sliceToUpstreamCone } from '../upstreamCone.util.js';

const MANIFEST_BY_ID: ReadonlyMap<string, ComponentManifestDTO> = new Map(ALL_MANIFESTS.map((m) => [m.componentId, m] as const));

/**
 * The `llm` component's manifest componentId is `${vendor}.${componentName}`
 * (see runner's manifestOf()) — `kineticflux.llm`, NOT the bare `llm` used in
 * earlier drafts of this guard. Kept as a local constant (same duplication-over-
 * cross-file-coupling convention as WEBHOOK_TRIGGER_COMPONENT_ID in
 * triggerSync.service.ts) rather than imported, since there is no shared
 * "well-known component id" module.
 */
const LLM_COMPONENT_ID = 'kineticflux.llm';

/**
 * The `kineticflux.llm` manifest's DEFAULT `modelSource` — read once from the
 * pinned manifest rather than hardcoded so this guard tracks the manifest if the
 * default ever moves. `modelSource` is a TAB input whose default `value` is
 * `KF_TIER` (runner `llm.component.ts`). `undefined` if a future runner pin drops
 * the input or its default — in which case a default-configured vertex is, by the
 * manifest's own contract, no longer KF-tier and correctly does NOT trip the guard.
 */
const LLM_MANIFEST_MODEL_SOURCE_DEFAULT: string | undefined = (() => {
  const input = MANIFEST_BY_ID.get(LLM_COMPONENT_ID)?.inputs.find((i) => i.name === 'modelSource');
  const value = input && 'value' in input ? input.value : undefined;
  return typeof value === 'string' ? value : undefined;
})();

/**
 * Returns true iff the flow graph contains an `llm` vertex whose EFFECTIVE
 * `modelSource` is a KF capability tier (`ModelSourceENUM.KF_TIER`) rather than a
 * BYO credential. KF tiers resolve JIT platform credentials that only the cloud
 * worker can reach — such a flow must never be allowed to run on an on-prem agent
 * (see the `executionTargetAgentId` check in enqueue/enqueuePartial).
 *
 * "Effective" is the crux (runsenq-1): the `kineticflux.llm` manifest now ships
 * `modelSource` with a `KF_TIER` DEFAULT that `applyDefaultInputs` fills at
 * runtime but that is NOT persisted into `node.data`. So the common case — a
 * default-configured KF-tier vertex — and any legacy vertex saved before the
 * field existed both carry NO `modelSource` key. Matching only the persisted
 * literal (the pre-fix behaviour) let those slip the guard and be enqueued to an
 * on-prem agent, where `build()` hard-fails (no `tierModelResolver`). We therefore
 * fall back to the manifest default when the key is absent:
 * `data.modelSource ?? <manifest default>`.
 *
 * The step is read as the run has it, moved to the live version (D122): one from before
 * `modelSource` existed that has a connection of its own runs with BYO.
 */
export function graphHasKfTierLlmVertex(data: FlowGraph): boolean {
  for (const n of liveGraph(data).graph.nodes ?? []) {
    if (n.type !== COMPONENT_NODE_TYPE) continue;
    const d = n.data;
    if (!d || d['componentId'] !== LLM_COMPONENT_ID) continue;
    const effectiveModelSource = (d['modelSource'] as string | undefined) ?? LLM_MANIFEST_MODEL_SOURCE_DEFAULT;
    if (effectiveModelSource === ModelSourceENUM.KF_TIER) return true;
  }
  return false;
}

/** Unknown components are not triggers: the caller may seed only what is known to be one. */
function isTriggerNode(node: FlowGraph['nodes'][number]): boolean {
  const { componentId } = node.data as { componentId?: unknown };
  return typeof componentId === 'string' && MANIFEST_BY_ID.get(componentId)?.kind === ComponentKindENUM.TRIGGER;
}

/** The trigger of the graph that stored inputs belong to, or null when they are not those of one trigger. */
function soleTriggerKeyOf(inputs: object | undefined, graph: FlowGraph): string | null {
  const [key, ...others] = Object.keys(inputs ?? {});
  return key !== undefined && others.length === 0 && graph.nodes.some((n) => n.id === key && isTriggerNode(n)) ? key : null;
}

/** User-facing message for the KF-tier / on-prem guardrail — shared by every rejection site so the wording never drifts. */
export const KF_TIER_ON_PREM_MESSAGE = 'This flow uses a KF capability tier on an LLM step, which runs in the cloud only. Set that step to BYO to run on an on-prem agent.';

/**
 * Why the on-prem agent `executionTargetAgentId` cannot run the graph, or null:
 * a KF-tier LLM vertex (KF tiers resolve JIT platform credentials that only the
 * cloud worker holds), or a Memory step. Shared by every run-creation entry point
 * (enqueue, enqueuePartial, enqueueSingleVertex, kickoffWithinTransaction,
 * resolvePublishedForTrigger) so the condition can never drift between them.
 */
function whyNotOnAgent(executionTargetAgentId: string | null | undefined, data: FlowGraph): { code: string; message: string } | null {
  if (executionTargetAgentId && graphHasKfTierLlmVertex(data)) return { code: 'KF_TIER_ON_PREM_AGENT', message: KF_TIER_ON_PREM_MESSAGE };
  return memoryOnAgent(executionTargetAgentId, data);
}

function assertRunsOnAgent(executionTargetAgentId: string | null | undefined, data: FlowGraph): void {
  const refusal = whyNotOnAgent(executionTargetAgentId, data);
  if (refusal) throw new BadRequestException(refusal.message);
}

const RECENT_RUN_LIMIT = 10;

export interface PreviewReuseInput {
  organizationId: string;
  flowId: string;
  targetVertexId: string;
}

export interface PreviewReuseResult {
  reusable: string[];
  mustReExecute: string[];
  lastRunAt: Date | null;
  /** Steps whose saved output is masked but would be needed, and which must not be run again just for that. */
  needsMaskedOutputs?: string[];
  /** Internal — used by enqueuePartial when reuseStrategy === REUSE. */
  seedOutputs?: Record<string, unknown>;
  primarySourceRunId?: string;
}

export interface EnqueuePartialInput {
  organizationId: string;
  flowId: string;
  targetVertexId: string;
  actorUserId?: string;
  reuseStrategy?: 'REUSE' | 'RERUN_ALL';
  priorityTier?: RunPriorityTierENUM;
  timeoutSeconds?: number;
  maxRetries?: number;
}

export interface EnqueueSingleVertexInput {
  organizationId: string;
  flowId: string;
  vertexId: string;
  /** Seed values for the vertex, merged over its authored config by the engine. */
  inputs?: object;
  actorUserId?: string;
  priorityTier?: RunPriorityTierENUM;
  timeoutSeconds?: number;
}

export interface EnqueueRunInput {
  organizationId: string;
  flowId: string;
  /**
   * Id for the new run, chosen by a caller whose source may deliver the same work
   * twice. If a run with this id exists already, enqueue throws
   * {@link RunAlreadyExistsError} and creates nothing.
   */
  flowRunId?: string;
  triggeredBy: RunTriggerENUM;
  /** Trigger that initiated this run; null/omitted for manual or scheduled runs. */
  triggerId?: string | null;
  /**
   * The GRAPH VERTEX of the trigger that fired, when `inputs` is already keyed
   * by it. Every ingress path that owns a trigger vertex (webhook ingress, the
   * connector event controllers, queue/stream message ingest) passes its own
   * `trigger.vertexId` here alongside `inputs: { [vertexId]: payload }`.
   *
   * Omitted/null means the run came in through the callable path — a manual/API
   * invocation, an MCP `tools/call`, a subflow call, or a rerun — whose vertex
   * is the flow's FlowInputTrigger. That distinction is what the
   * unwrap / interface-validation / re-key block in `enqueue` keys on: a flow
   * can contain a FlowInputTrigger AND a webhook trigger at once, so graph
   * containment alone cannot tell us which one fired.
   */
  triggerVertexId?: string | null;
  /** `inputs` are those that an earlier run was stored with. The trigger that they are keyed by is taken for the one that fired (svc-098-01). */
  replay?: boolean;
  actorUserId?: string;
  inputs?: object;
  priorityTier?: RunPriorityTierENUM;
  timeoutSeconds?: number;
  maxRetries?: number;
  parentFlowRunId?: string;
  /** For a rerun: create nothing, and throw {@link RunAlreadyRerunError}, when `parentFlowRunId` was rerun already. */
  rerunOnce?: boolean;
  /** Which version to run. Defaults to 'prod'. */
  mode?: 'test' | 'prod';
  /** The caller has just saved the draft: read it from the primary, for a replica may not have it yet. */
  draftJustSaved?: boolean;
  /** Run this version, of the draft or the published one, or none (FLOW_VERSION_STALE), for somebody may have saved or published since the caller read it. */
  expectedVersionId?: string | null;
  /** Conversation session key — set by the Slack/chat ingress; null otherwise. */
  sessionId?: string | null;
  /** The principal (Slack user/bot) that initiated the run; null otherwise. */
  principalId?: string | null;
  /**
   * Virtual-MCP-server attribution (program D / flow-as-tool). Set ONLY by the
   * MCP `tools/call` dispatcher when `triggeredBy === MCP` so the run row (and
   * `kf_get_run_result` polling, which scopes by it) can be tied back to the
   * server that invoked it; null/omitted for every other trigger.
   */
  mcpServerId?: string | null;
  /**
   * rerun-ux: the FIRST run id in this run's rerun chain — null/omitted for a
   * run that starts a new chain. Set by RunsRerunService; threaded straight
   * through to the persisted FlowRun row.
   */
  rootFlowRunId?: string | null;
  /**
   * rerun-ux: whether the runner's automatic-retry policy applies to this run.
   * Somebody who waits for the result gets the failure at once, not after the
   * backoff of 30 seconds and more: callers that wait pass `false`, and it is the
   * default of a test run unless the caller asks for `maxRetries`. Everything else
   * defaults to `true`. RunsRerunService
   * carries this knob over VERBATIM from the original run (`original.autoRetry`)
   * — a rerun's auto-retry setting matches whatever the run it's rerunning had,
   * it is not forced off (spec 2026-07-18-rerun-ux: knob carry-over).
   */
  autoRetry?: boolean;
  /**
   * rerun-ux: pins this run to a SPECIFIC historical FlowVersion snapshot
   * rather than resolving `flow.publishedVersionId`/`draftVersionId` — used
   * when rerunning a past run against the exact graph it originally ran
   * against. When present, every version-resolution step (targetVersionId,
   * FLOW_NOT_PUBLISHED/FLOW_HAS_NO_DRAFT) is skipped; every OTHER guard
   * (budget, KF-tier, artifact validation, input validation) still runs
   * against `snapshot`.
   */
  versionSource?: { flowVersionId: string; snapshot: object };
}

/**
 * Deadline for the post-commit `queue.add()` (RES-SVC-3).
 *
 * BullMQ's `Job.addJob` awaits `queue.waitUntilReady()`, which resolves only on
 * ioredis' `'ready'` or `'end'` — and the default `retryStrategy` reconnects
 * forever, so `'end'` never arrives. Without this bound a Redis outage made the
 * add hang, which meant the `PostCommitEnqueueError` recovery below (dedup-claim
 * confirmation + boot reconciler re-enqueue) could never engage: the HTTP
 * request simply blocked, holding a committed QUEUED row.
 */
export const QUEUE_ADD_TIMEOUT_MS = 5_000;

/** Shared BullMQ job options. Exported so runsReconciler can reuse them without drift. */
export const JOB_OPTS = {
  removeOnComplete: { age: 3600 },
  removeOnFail: { age: 86400 },
  attempts: 1,
} as const;

/**
 * Minimal descriptor returned by kickoffWithinTransaction so callers can
 * enqueue the Bull job post-commit (after the outer transaction has committed)
 * without risking a queued job that points at a non-existent FlowRun row.
 */
export interface QueueDescriptor {
  flowRunId: string;
  tier: RunPriorityTierENUM;
  /**
   * SECURITY (audit runner-M2): per-enqueue opaque nonce echoed in the
   * BullMQ job payload. The runner verifies it against the row's
   * `enqueueNonce` before processing — replay-style attacks against Redis
   * cannot forge a valid nonce.
   */
  enqueueNonce: string;
  executionTargetAgentId?: string | null;
}

/**
 * The persisted fields that kickoffWithinTransaction needs from the caller.
 * Validation and version resolution happen before the transaction opens.
 */
export interface KickoffTransactionInput {
  organizationId: string;
  flowId: string;
  /** See EnqueueRunInput.flowRunId. Minted by the entity when omitted. */
  flowRunId?: string;
  triggeredBy: RunTriggerENUM;
  /** Trigger that initiated this run; null for manual or scheduled runs. */
  triggerId?: string | null;
  actorUserId?: string;
  parentFlowRunId?: string;
  /** See EnqueueRunInput.rerunOnce. */
  rerunOnce?: boolean;
  inputs?: object;
  priorityTier: RunPriorityTierENUM;
  maxRetries: number;
  timeoutSeconds?: number | null;
  flowSnapshot: object;
  flowVersionId?: string;
  executionTargetAgentId?: string | null;
  /** Conversation session key — set by the Slack/chat ingress; null otherwise. */
  sessionId?: string | null;
  /** The principal (Slack user/bot) that initiated the run; null otherwise. */
  principalId?: string | null;
  /** Virtual-MCP-server attribution (program D); null for every non-MCP run. */
  mcpServerId?: string | null;
  /** Partial-run fields — omit for full runs. */
  kind?: FlowRunKindENUM;
  targetVertexId?: string | null;
  seedOutputs?: Record<string, unknown> | null;
  /** rerun-ux: see EnqueueRunInput.rootFlowRunId. */
  rootFlowRunId?: string | null;
  /** rerun-ux: see EnqueueRunInput.autoRetry. Defaults to `true` when omitted. */
  autoRetry?: boolean;
}

/**
 * Pre-computed run payload (runsenq-3): the per-enqueue nonce plus the
 * (possibly S3-offloaded) inputs to persist. Produced by prepareRunPayload()
 * BEFORE a transaction opens so the S3 PUT never runs inside dataSource.transaction
 * — where it would extend a FOR-UPDATE lock hold (schedule-poller path) or hold a
 * pooled DB connection across a network round-trip. The nonce is the S3 object key
 * AND the row's enqueueNonce, so the two must be minted together here.
 */
interface PreparedRunPayload {
  enqueueNonce: string;
  inputsToStore: object;
  /** Where the inputs are, if `inputsToStore` is only the note about them. */
  offloadedInputsKey: string | null;
}

@Injectable()
export class RunsEnqueueService {
  private readonly log = new Logger(RunsEnqueueService.name);

  constructor(
    @InjectRepository(FlowRun) private readonly runsRepo: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly runsReadRepo: Repository<FlowRun>,
    @InjectRepository(Organization, 'read')
    private readonly orgReadRepo: Repository<Organization>,
    @InjectRepository(Flow, 'read')
    private readonly flowReadRepo: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read')
    private readonly flowVersionReadRepo: Repository<FlowVersion>,
    @InjectQueue(RUN_QUEUE_BY_TIER.DEFAULT) private readonly defaultQueue: Queue,
    @InjectQueue(RUN_QUEUE_BY_TIER.HIGH) private readonly highQueue: Queue,
    @InjectQueue(RUN_QUEUE_BY_TIER.LOW) private readonly lowQueue: Queue,
    private readonly events: KFEventEmitterV2,
    private readonly artifactValidation: ArtifactValidationService,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly budgetGate: BudgetGate,
    private readonly payloadOffload: PayloadOffloadService,
  ) {}

  /**
   * What a trigger brought belongs to its vertex. When the flow has that trigger no more, nobody would read
   * it, and the rerun would go on with nothing. The graph of the original run says what the key names.
   */
  private async assertTriggerStillThere(input: EnqueueRunInput, graph: FlowGraph): Promise<void> {
    const [key, ...others] = Object.keys(input.inputs ?? {});
    if (key === undefined || others.length > 0 || !input.parentFlowRunId || graph.nodes.some((n) => n.id === key)) return;
    const original = await this.runsReadRepo.findOne({ where: { flowRunId: input.parentFlowRunId, organizationId: input.organizationId }, select: { flowRunId: true, flowSnapshot: true } });
    if (!original?.flowSnapshot || soleTriggerKeyOf(input.inputs, original.flowSnapshot) === null) return;
    throw new ConflictException({
      code: 'RUN_TRIGGER_GONE',
      message: 'The data of this run came in through a trigger that the flow no longer has. Rerun it in its original version, or without its data.',
      vertexId: key,
    });
  }

  async enqueue(input: EnqueueRunInput): Promise<FlowRun> {
    const org = await this.orgReadRepo.findOne({
      where: { organizationId: input.organizationId },
    });
    if (!org) throw new NotFoundException(`Organization not found: ${input.organizationId}`);
    assertNotSuspended(org);

    const fromWriter = input.draftJustSaved || input.expectedVersionId !== undefined;
    const flowRepo = fromWriter ? this.dataSource.getRepository(Flow) : this.flowReadRepo;
    const flowVersionRepo = fromWriter ? this.dataSource.getRepository(FlowVersion) : this.flowVersionReadRepo;
    const flow = await flowRepo.findOne({
      where: { flowId: input.flowId, organizationId: input.organizationId },
    });
    if (!flow) throw new NotFoundException(`Flow not found: ${input.flowId}`);

    if (!flow.isActive) {
      throw new ConflictException({
        code: 'FLOW_DISABLED',
        message: `Flow ${input.flowId} is disabled and cannot be run.`,
      });
    }

    // Resolve which version to execute: either a pinned versionSource snapshot
    // (rerun-ux — rerunning against the EXACT historical FlowVersion a prior
    // run executed) or the normal mode-based publishedVersionId/draftVersionId
    // lookup. Every guard below (budget, KF-tier, artifact validation, input
    // validation) runs identically against the resolved `version` regardless
    // of which branch produced it.
    const mode = input.mode ?? 'prod';
    let targetVersionId: string;
    let version: { data: FlowGraph; flowInterface: FlowVersion['flowInterface'] };

    if (input.versionSource) {
      targetVersionId = input.versionSource.flowVersionId;
      // Best-effort: load the ORIGINAL FlowVersion row for its flowInterface —
      // input validation still needs a contract to validate against. The row
      // may be gone (old versions can be pruned); proceed with
      // flowInterface: null rather than failing the rerun — the snapshot
      // still validates structurally downstream.
      const originalVersion = await this.flowVersionReadRepo.findOne({
        where: { flowVersionId: input.versionSource.flowVersionId, organizationId: input.organizationId },
      });
      version = {
        data: input.versionSource.snapshot as FlowGraph,
        flowInterface: originalVersion?.flowInterface ?? null,
      };
    } else {
      const resolvedVersionId = mode === 'test' ? flow.draftVersionId : flow.publishedVersionId;
      if (!resolvedVersionId) {
        throw new ConflictException({
          code: mode === 'test' ? 'FLOW_HAS_NO_DRAFT' : 'FLOW_NOT_PUBLISHED',
          message: mode === 'test' ? 'Flow has no draft version to test-run.' : 'Flow has no published version. Publish before running.',
        });
      }
      if (input.expectedVersionId !== undefined && input.expectedVersionId !== resolvedVersionId) {
        throw new ConflictException({ code: 'FLOW_VERSION_STALE', message: 'The flow was changed in the meantime.', currentVersionId: resolvedVersionId });
      }
      targetVersionId = resolvedVersionId;

      const found = await flowVersionRepo.findOne({
        where: { flowVersionId: targetVersionId, organizationId: input.organizationId },
      });
      if (!found) {
        throw new NotFoundException(`FlowVersion ${targetVersionId} not found.`);
      }
      version = { data: found.data, flowInterface: found.flowInterface };
    }

    // A callable flow's inputs are STORED keyed by the FlowInputTrigger vertex id
    // — the same vertex-keyed shape webhook/schedule triggers use — so the runner's
    // strict `rootInputs[vertex.id]` lookup seeds the trigger (no whole-map fallback,
    // no foreign-payload leak). `flowInputTriggerVertexId` is null for a non-callable
    // flow (and for the rare stamped-interface flow whose snapshot carries no trigger
    // node); those keep their inputs shape unchanged.
    const flowInputTriggerVertexId = findFlowInputTriggerVertexId(version.data);

    // Did the FlowInputTrigger fire, or another trigger? A flow can contain a
    // FlowInputTrigger AND a webhook/queue trigger simultaneously, so graph
    // CONTAINMENT of the former cannot answer that — only the caller can, via
    // `triggerVertexId`. Ingress callers name their own trigger vertex (and have
    // already keyed `inputs` by it, the same shape the schedule poller uses);
    // everything else omits it and is by definition the callable path.
    //
    // Everything below — the rerun unwrap, the interface validation, and the
    // re-key — applies ONLY to the FlowInputTrigger path. The declared interface
    // describes THAT vertex's contract: validating a webhook body against it
    // would 422 the delivery (any required field) or strip it to `{}`, and the
    // re-key would then hand the webhook's own vertex nothing at all.
    if (input.replay) await this.assertTriggerStillThere(input, version.data);
    const firedVertexId = input.triggerVertexId ?? (input.replay ? soleTriggerKeyOf(input.inputs, version.data) : null);
    const firedFlowInputTrigger = firedVertexId == null || firedVertexId === flowInputTriggerVertexId;

    // Coercive interface validation: if the flow declares a typed I/O contract
    // (callable=true), validate + coerce the caller's inputs against it now —
    // before any transaction opens — so a mismatch returns 422 with no run created.
    let effectiveInputs: Record<string, unknown> = (input.inputs as Record<string, unknown> | undefined) ?? {};
    // Rerun idempotency: RunsRerunService / bulk rerun replay a prior run's STORED
    // inputs, already keyed by the trigger vertex id. Unwrap back to the flat
    // declared-field map before validation — the validator keys on the declared
    // fields, so the wrapper key would otherwise be stripped and the inputs lost.
    if (firedFlowInputTrigger && flowInputTriggerVertexId && isSoleKeyedBy(effectiveInputs, flowInputTriggerVertexId)) {
      const inner = effectiveInputs[flowInputTriggerVertexId];
      if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
        effectiveInputs = inner as Record<string, unknown>;
      }
    }
    if (firedFlowInputTrigger && version.flowInterface?.callable) {
      // One derivability predicate across every consumer of a stamped
      // interface (FLOWIO-TYPES-FU b) — see deriveFlowInputSchema's doc for why
      // "derivable" must mean the same thing here as it does to MCP eligibility.
      const derived = deriveFlowInputSchema(version.flowInterface);
      if (!derived.ok) {
        throw new UnprocessableEntityException({
          code: 'FLOW_INTERFACE_SCHEMA_ERROR',
          message: 'Flow interface is malformed and cannot validate inputs',
          detail: derived.detail,
        });
      }
      const parsed = derived.zod.safeParse(effectiveInputs);
      if (!parsed.success) {
        throw new UnprocessableEntityException({
          code: 'FLOW_INPUT_VALIDATION_FAILED',
          message: 'Run inputs do not match the flow interface',
          errors: parsed.error.issues.map((i) => ({ field: i.path.join('.') || '(root)', message: i.message })),
        });
      }
      effectiveInputs = parsed.data;
    }
    // Normalize storage to the vertex-keyed shape for callable flows so the
    // executor seeds the FlowInputTrigger via `rootInputs[vertex.id]`. Inputs
    // from any other trigger are ALREADY vertex-keyed by their own ingress and
    // pass through untouched.
    const inputsForRun: Record<string, unknown> = firedFlowInputTrigger && flowInputTriggerVertexId ? { [flowInputTriggerVertexId]: effectiveInputs } : effectiveInputs;

    // SECURITY (svc-094-01, ruling D13): the engine copies a root vertex's seed
    // over its saved settings. For a trigger that is how the payload arrives; for
    // any other step it would let a caller who may only run flows replace, say,
    // the URL a stored connection is sent to. Refused rather than dropped, so
    // nobody believes the values were used. An ingress names the vertex that its
    // stored trigger row belongs to, and that row takes FLOW_EDIT to create.
    const nodeById = new Map(version.data.nodes.map((n) => [n.id, n] as const));
    const seededSteps = Object.keys(inputsForRun).filter((id) => id !== firedVertexId && nodeById.has(id) && !isTriggerNode(nodeById.get(id)!));
    if (seededSteps.length > 0) {
      throw new BadRequestException({
        code: 'RUN_INPUT_NOT_A_TRIGGER',
        message: `Run inputs can only be given to a trigger, not to a step. Change the settings of the step in the flow instead: ${seededSteps.join(', ')}`,
        vertexIds: seededSteps,
      });
    }

    // Guard ordering (roulette F2): the cheap, deterministic LOCAL guards
    // (KF-tier, artifact) run BEFORE the network budget gate below, so a
    // structurally-invalid flow is rejected with its accurate 400/409 without a
    // token-svc round-trip — and, during a token-svc outage, still gets that
    // deterministic rejection rather than a misleading 503. (Input-interface
    // validation above keeps its position — already correctly before the gate.)

    // KF-tier / on-prem guardrail: fail fast, before any transaction opens, so
    // a rejected enqueue never touches the DB. kickoffWithinTransaction below
    // re-checks the same condition as a backstop for callers that reach it
    // directly (TemplateTestRunService, the schedule poller).
    assertRunsOnAgent(flow.executionTargetAgentId, version.data);

    // Artifact destination validation at enqueue time (§13.1 rule 2).
    // Phase 1: no-op because IsDestination rejects LOCAL_FS at the DTO layer.
    // Errors here mean destination_capability_missing (e.g. LOCAL_FS on cloud runner).
    const artifactValidation = await this.artifactValidation.validateForEnqueue(version.data, null);
    if (artifactValidation.errors.length > 0) {
      throw new ConflictException({
        code: 'destination_capability_missing',
        errors: artifactValidation.errors,
        message: 'Flow contains artifact destinations incompatible with the target runner.',
      });
    }

    // The ONLY enqueue gate, since FLUX-UX-1 C3 retired the cents dimension.
    // It is unconditional by design (flow-compute billing, bryced ruling
    // 2026-08-01 #3): every run that starts is charged for its compute time,
    // LLM or not, so gating it on the graph containing a cost-incurring
    // component would let an org with a zero balance run pure-integration flows
    // for free forever.
    //
    // Check-then-act, no reservation (ruled): overshoot is bounded at roughly
    // one credit per concurrent run. Bounded-overshoot semantics live entirely
    // in BudgetGate.assertCreditsAvailable — not re-wrapped here.
    //
    // ADMISSION → 'deny' (SVC-SEC-054 ruling #18). No run row exists yet and
    // nothing has been dispatched, so the answer to "has billable work already
    // started?" is no. A token-svc outage therefore refuses the enqueue with a
    // 503 rather than starting an unmeterable, uncappable run. This is the
    // ruling's accepted cost: a token-svc outage IS a run-enqueue outage.
    await this.budgetGate.assertCreditsAvailable(input.organizationId, 'deny');

    const tier = input.priorityTier ?? org.runsPriorityTier;
    const maxRetries = Math.min(input.maxRetries ?? 3, MAX_RUN_ATTEMPTS); // a re-run brings that of a run from before the limit

    // Offload BEFORE the transaction opens (runsenq-3) so the S3 PUT does not hold
    // a pooled DB connection across a network round-trip. Guards + budget above
    // have already passed, so an offloaded payload here always corresponds to a run
    // we intend to persist.
    const prepared = await this.prepareRunPayload(input.organizationId, inputsForRun, flow.executionTargetAgentId);

    // Persist inside a transaction, then enqueue + emit post-commit so a
    // rollback never leaks a queued job pointing at a non-existent run row.
    const { run, queueDescriptor } = await this.dataSource.transaction((em) =>
      this.kickoffWithinTransaction(
        em,
        {
          organizationId: input.organizationId,
          flowId: input.flowId,
          flowRunId: input.flowRunId,
          triggeredBy: input.triggeredBy,
          triggerId: input.triggerId ?? null,
          actorUserId: input.actorUserId,
          parentFlowRunId: input.parentFlowRunId,
          rerunOnce: input.rerunOnce,
          inputs: inputsForRun,
          priorityTier: tier,
          maxRetries,
          timeoutSeconds: input.timeoutSeconds,
          flowSnapshot: version.data, // frozen at enqueue time from resolved version
          flowVersionId: targetVersionId,
          executionTargetAgentId: flow.executionTargetAgentId,
          sessionId: input.sessionId ?? null,
          principalId: input.principalId ?? null,
          mcpServerId: input.mcpServerId ?? null,
          rootFlowRunId: input.rootFlowRunId ?? null,
          autoRetry: input.autoRetry ?? (mode !== 'test' || input.maxRetries !== undefined),
        },
        prepared,
      ),
    );

    // slack-1: the FlowRun row committed above; the queue hand-off is post-commit.
    // If it fails (Redis blip / restart race) the row is durable and the
    // reconciler (RunsReconcilerService.reconcileStaleQueuedRuns) is the guaranteed
    // backstop that re-enqueues it — so do NOT let a raw throw here be read as "no
    // run was created". Signal it DISTINCTLY, carrying the committed flowRunId, so a
    // webhook ingress holding a dedup claim CONFIRMS the claim rather than releasing
    // it: releasing would let a delivery retry create a SECOND run while the
    // reconciler independently re-runs the first (double execution / double spend).
    // Non-webhook callers that don't catch this still get the same 500 as before.
    try {
      await this.enqueueRun(queueDescriptor);
    } catch (err) {
      this.log.warn(`enqueueRun failed post-commit flowRunId=${run.flowRunId} (run committed; boot reconciler will re-enqueue): ${(err as Error).message}`);
      throw new PostCommitEnqueueError(run.flowRunId, err as Error);
    }

    // svc-32-F2: treat the post-commit event emit as best-effort.  The BullMQ job
    // has already been enqueued and the FlowRun row committed — both are durable.
    // Surfacing an event-bus failure as an enqueue 5xx at this point would make the
    // caller think the run failed, while the job is already executing.  A naive
    // client retry could double-run the flow.  Wrap in try/catch + log so the
    // caller sees 2xx and the run executes; the missing audit event is acceptable
    // vs a double-run or a spurious error.
    try {
      await this.events.sendMessage('run.enqueued', {
        actorUserId: input.actorUserId ?? null,
        flowRunId: run.flowRunId,
        organizationId: run.organizationId,
        flowVersionId: targetVersionId,
        mode,
      });
    } catch (err) {
      this.log.warn(`run.enqueued event failed (run already queued — best-effort) flowRunId=${run.flowRunId}: ${(err as Error).message}`);
    }

    KFMetrics.runEnqueued.add(1, { org_id: input.organizationId, trigger_type: input.triggeredBy });

    return run;
  }

  /**
   * Persists a FlowRun row within the given EntityManager (caller's transaction).
   * Does NOT touch any queue or emit any event — those are post-commit concerns.
   * Returns a QueueDescriptor so the caller can call enqueueRun() after commit.
   *
   * This is the primary integration point for TemplateTestRunService, which
   * opens its own transaction to atomically create ephemeral Flow + FlowVersion
   * + FlowRun, then calls enqueueRun() post-commit.
   */
  async kickoffWithinTransaction(em: EntityManager, input: KickoffTransactionInput, prepared?: PreparedRunPayload): Promise<{ run: FlowRun; queueDescriptor: QueueDescriptor }> {
    // KF-tier / on-prem guardrail (backstop): enqueue()/enqueuePartial() already
    // reject before opening a transaction, but this is the single choke point
    // EVERY run-creation path funnels through — TemplateTestRunService.kickoff()
    // and the schedule poller's claimAndFire() both call this directly, bypassing
    // those pre-transaction checks entirely. Checked again here, first, before
    // any row is written or side effect (payload offload) runs.
    //
    // Scope the backstop to the sub-graph that will EXECUTE. For a PARTIAL run the
    // worker slices upstream from the target, so a violating vertex downstream of
    // the target never runs — validate the target's upstream cone, consistent with
    // enqueuePartial's pre-transaction guard and enqueueSingleVertex (runsenq-4).
    // Full / single-vertex / schedule / template runs carry a snapshot that already
    // IS the unit of execution, so they validate it whole (unchanged).
    const guardGraph = input.kind === FlowRunKindENUM.PARTIAL && input.targetVertexId ? sliceToUpstreamCone(input.flowSnapshot as FlowGraph, input.targetVertexId) : (input.flowSnapshot as FlowGraph);
    assertRunsOnAgent(input.executionTargetAgentId, guardGraph);

    // Artifact-destination validation (backstop): like the KF-tier guard above,
    // enqueue()/enqueueSingleVertex() already run this before opening a
    // transaction, but TemplateTestRunService.kickoff() and the schedule poller
    // reach this chokepoint DIRECTLY and would otherwise skip it entirely. The
    // poller path is ALSO gated in resolveScheduledKickoffInput (skip-reason, so
    // a LOCAL_FS schedule doesn't throw and roll its claim transaction back into
    // a hot re-fire loop); this throwing backstop covers the template-test path
    // and any future direct caller. validateForEnqueue is a pure in-memory graph
    // walk, so the repeat call the HTTP callers make here returns the identical
    // result — defense-in-depth, not double-work that changes behavior. Inert in
    // Phase 1 (LOCAL_FS is rejected at the DTO layer); Phase 3 must thread the
    // resolved Runner into KickoffTransactionInput so this validates against the
    // real target rather than the always-null it (and the HTTP callers) pass now.
    const artifactBackstop = await this.artifactValidation.validateForEnqueue(guardGraph, null);
    if (artifactBackstop.errors.length > 0) {
      throw new ConflictException({
        code: 'destination_capability_missing',
        errors: artifactBackstop.errors,
        message: 'Flow contains artifact destinations incompatible with the target runner.',
      });
    }

    const refusal = await runRefusal(em, input.organizationId, guardGraph, input.executionTargetAgentId);
    if (refusal) throw new ConflictException(refusal);

    // Offload timing (runsenq-3): the S3 PUT (up to a 15s timeout) must run BEFORE
    // the transaction opens so it never extends a FOR-UPDATE lock hold / holds a
    // pooled DB connection across the network round-trip. enqueue()/enqueuePartial()
    // pass a `prepared` payload computed by prepareRunPayload() pre-transaction.
    // Direct callers that reach this chokepoint INSIDE their own transaction
    // (schedule poller, TemplateTestRunService) and do not pre-prepare fall back to
    // an inline offload — unchanged from before, and a no-op for their small
    // payloads (a schedule tick carries only a timestamp + timezone). maybeOffload
    // (M18) returns the payload unchanged when below threshold / disabled, so the
    // normal path is behavior-identical; only the PUT's timing moves.
    const { enqueueNonce, inputsToStore, offloadedInputsKey } = prepared ?? (await this.prepareRunPayload(input.organizationId, input.inputs, input.executionTargetAgentId));

    // `flow_runs` is partitioned, so its primary key is (flowRunId, enqueuedAt)
    // and does not make flowRunId unique. The lock serialises two deliveries of
    // the same message; whoever comes second sees the committed row.
    if (input.flowRunId) {
      await em.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0::bigint))`, [`flow-run:${input.flowRunId}`]);
      if (await em.getRepository(FlowRun).existsBy({ flowRunId: input.flowRunId, organizationId: input.organizationId })) {
        throw new RunAlreadyExistsError(input.flowRunId);
      }
    }

    if (input.triggeredBy === RunTriggerENUM.MANUAL_RERUN && input.parentFlowRunId) {
      await lockForRerun(em, input.rootFlowRunId ?? input.parentFlowRunId);
      if (input.rerunOnce) await assertNotRerun(em, input.organizationId, input.parentFlowRunId);
    }

    const run = await em.save(
      FlowRun,
      em.create(FlowRun, {
        ...(input.flowRunId ? { flowRunId: input.flowRunId } : {}),
        organizationId: input.organizationId,
        flowId: input.flowId,
        actorUserId: input.actorUserId ?? null,
        parentFlowRunId: input.parentFlowRunId ?? null,
        triggerId: input.triggerId ?? null,
        status: RunStatusENUM.QUEUED,
        triggeredBy: input.triggeredBy,
        priorityTier: input.priorityTier,
        inputs: inputsToStore,
        offloadedInputsKey,
        flowSnapshot: input.flowSnapshot,
        flowVersionId: input.flowVersionId ?? null,
        attempt: 1,
        maxRetries: input.maxRetries,
        autoRetry: input.autoRetry ?? true,
        timeoutSeconds: input.timeoutSeconds ?? null,
        enqueueNonce,
        executionTargetAgentId: input.executionTargetAgentId ?? null,
        sessionId: input.sessionId ?? null,
        principalId: input.principalId ?? null,
        mcpServerId: input.mcpServerId ?? null,
        rootFlowRunId: input.rootFlowRunId ?? null,
        // Partial-run fields (only set when provided)
        ...(input.kind !== undefined ? { kind: input.kind } : {}),
        ...(input.targetVertexId !== undefined ? { targetVertexId: input.targetVertexId } : {}),
        ...(input.seedOutputs !== undefined ? { seedOutputs: input.seedOutputs } : {}),
      }),
    );

    const queueDescriptor: QueueDescriptor = {
      flowRunId: run.flowRunId,
      tier: input.priorityTier,
      enqueueNonce,
      executionTargetAgentId: input.executionTargetAgentId ?? null,
    };

    return { run, queueDescriptor };
  }

  /**
   * Mint the per-enqueue nonce and offload large inputs to S3 (storing a $ref
   * marker in place of the payload), OUTSIDE any DB transaction (runsenq-3).
   * maybeOffload (M18) serializes the payload once for both the threshold check
   * and the upload and returns it unchanged when below threshold or when offload
   * is disabled — so the common (small-payload) path is a cheap no-op and only the
   * timing of any actual S3 PUT changes. The returned nonce keys both the S3 object
   * and the FlowRun row's enqueueNonce, so it is generated here alongside the offload.
   *
   * Only for a run on an agent, which gets its inputs from svc. The worker in the cloud reads
   * the row itself and cannot read the bucket: it would run with the marker (svc-079-01).
   */
  private async prepareRunPayload(organizationId: string, inputs: object | undefined, executionTargetAgentId: string | null | undefined): Promise<PreparedRunPayload> {
    const enqueueNonce = randomUUID();
    const all = inputs ?? {};
    const inputsToStore: object = executionTargetAgentId ? await this.payloadOffload.maybeOffload(organizationId, enqueueNonce, 'inputs', all) : all;
    return { enqueueNonce, inputsToStore, offloadedInputsKey: inputsToStore === all ? null : inputsKeyOf(organizationId, enqueueNonce) };
  }

  /**
   * Adds the run job to the appropriate BullMQ queue.
   * Must be called AFTER the transaction that created the FlowRun has committed.
   */
  async enqueueRun(descriptor: QueueDescriptor): Promise<void> {
    if (descriptor.executionTargetAgentId) {
      await this.dataSource.query(`SELECT pg_notify('agent_run_pending', $1)`, [`${descriptor.executionTargetAgentId}:${descriptor.flowRunId}`]);
      return;
    }
    const queue = this.queueForTier(descriptor.tier);
    // Bounded so a Redis outage becomes a throw the post-commit recovery can act
    // on, rather than a hang (RES-SVC-3 — see QUEUE_ADD_TIMEOUT_MS).
    const added = queue.add('run', { flowRunId: descriptor.flowRunId, enqueueNonce: descriptor.enqueueNonce }, { ...JOB_OPTS, jobId: descriptor.flowRunId });
    await withDeadline(added, QUEUE_ADD_TIMEOUT_MS, `queue.add(${descriptor.flowRunId})`);
  }

  async enqueuePartial(input: EnqueuePartialInput): Promise<FlowRun> {
    this.log.log(`enqueuePartial start org=${input.organizationId} flow=${input.flowId} target=${input.targetVertexId} reuse=${input.reuseStrategy ?? 'none'} actor=${input.actorUserId ?? '-'}`);
    const org = await this.orgReadRepo.findOne({
      where: { organizationId: input.organizationId },
    });
    if (!org) throw new NotFoundException(`Organization not found: ${input.organizationId}`);
    assertNotSuspended(org);

    const flow = await this.flowReadRepo.findOne({
      where: { flowId: input.flowId, organizationId: input.organizationId },
    });
    if (!flow) throw new NotFoundException(`Flow not found: ${input.flowId}`);

    if (!flow.isActive) {
      throw new ConflictException({
        code: 'FLOW_DISABLED',
        message: `Flow ${input.flowId} is disabled and cannot be run.`,
      });
    }

    // Partial runs are an editing-loop concern — use the draft version.
    const targetVersionId = flow.draftVersionId ?? flow.publishedVersionId;
    if (!targetVersionId) {
      throw new ConflictException({
        code: 'FLOW_HAS_NO_VERSION',
        message: `Flow ${input.flowId} has no version to run against.`,
      });
    }

    const version = await this.flowVersionReadRepo.findOne({
      where: { flowVersionId: targetVersionId, organizationId: input.organizationId },
    });
    if (!version) {
      throw new NotFoundException(`FlowVersion ${targetVersionId} not found.`);
    }

    const graphData = version.data;

    // Both "vertex doesn't exist" and "vertex is not a component" return 400.
    const node = graphData.nodes.find((n) => n.id === input.targetVertexId);
    if (!node || node.type !== COMPONENT_NODE_TYPE) {
      throw new BadRequestException({
        code: 'INVALID_PARTIAL_TARGET',
        message: `Vertex ${input.targetVertexId} is not a component node.`,
      });
    }

    // KF-tier / on-prem guardrail (runsenq-4): scope the guard to the sub-graph a
    // partial run actually EXECUTES — the target plus its upstream cone — NOT the
    // whole draft graph. The worker slices upstream from the target, so a KF-tier
    // LLM vertex DOWNSTREAM of the target never runs and must not block the partial
    // run (enqueueSingleVertex guards its one-node slice for the same reason). Runs
    // after the invalid-target check (so the cone is computed against a real target)
    // and before the budget gate (cheap local guard before the token-svc round-trip,
    // roulette F2). kickoffWithinTransaction re-applies the same cone-scoped check as
    // a backstop for callers that reach it directly.
    const executedSubgraph = sliceToUpstreamCone(graphData, input.targetVertexId);
    assertRunsOnAgent(flow.executionTargetAgentId, executedSubgraph);

    // Unconditional credits gate — see enqueue() for why it does not ask
    // whether the graph is cost-incurring, and for why a degraded token-svc
    // denies (ADMISSION: no run row yet, nothing dispatched). Runs AFTER the
    // deterministic local guards above (KF-tier, invalid-target) so those cheap
    // rejections never pay a token-svc round-trip (roulette F2), and before the
    // reuse preview so an over-budget org doesn't do that walk-back for nothing.
    await this.budgetGate.assertCreditsAvailable(input.organizationId, 'deny');

    const tier = input.priorityTier ?? org.runsPriorityTier;
    const maxRetries = Math.min(input.maxRetries ?? 3, MAX_RUN_ATTEMPTS);

    let seedOutputs: Record<string, unknown> | null = null;
    let parentFlowRunId: string | null = null;
    if (input.reuseStrategy === 'REUSE') {
      const preview = await this.previewReuse({
        organizationId: input.organizationId,
        flowId: input.flowId,
        targetVertexId: input.targetVertexId,
      });
      // Running such a step again could repeat a write, so the person decides. (runner-003-03)
      const masked = preview.needsMaskedOutputs ?? [];
      if (masked.length > 0) {
        const names = masked.map((id) => {
          const label: unknown = graphData.nodes.find((n) => n.id === id)?.data?.label;
          return (typeof label === 'string' && label.trim()) || id;
        });
        throw new ConflictException({
          code: 'PARTIAL_RUN_NEEDS_MASKED_OUTPUT',
          message: `The output of ${names.length === 1 ? 'step' : 'the steps'} ${names.join(', ')} was saved without its secret values, so the next step cannot use it. Start at this step or run the whole flow.`,
          vertexIds: masked,
        });
      }
      if (preview.seedOutputs) {
        seedOutputs = preview.seedOutputs;
        parentFlowRunId = preview.primarySourceRunId ?? null;
      }
    }

    // Offload BEFORE the transaction opens (runsenq-3), consistent with enqueue().
    // A partial run seeds from prior outputs, not caller inputs, so this payload is
    // empty and the offload is a no-op — but keeping the same pre-transaction shape
    // avoids ever growing an in-transaction S3 PUT here later.
    const prepared = await this.prepareRunPayload(input.organizationId, {}, flow.executionTargetAgentId);

    // Route through the shared transaction helper so the FlowRun commit and the
    // queue.add happen in the same atomic pattern as enqueue(): the row is never
    // committed without a subsequent queue.add attempt, and the
    // reconciler handles the case where queue.add fails post-commit.
    const { run, queueDescriptor } = await this.dataSource.transaction((em) =>
      this.kickoffWithinTransaction(
        em,
        {
          organizationId: input.organizationId,
          flowId: input.flowId,
          triggeredBy: RunTriggerENUM.MANUAL_UI,
          triggerId: null,
          actorUserId: input.actorUserId,
          parentFlowRunId: parentFlowRunId ?? undefined,
          inputs: {},
          priorityTier: tier,
          maxRetries,
          timeoutSeconds: input.timeoutSeconds,
          flowSnapshot: graphData,
          flowVersionId: targetVersionId,
          executionTargetAgentId: flow.executionTargetAgentId ?? null,
          kind: FlowRunKindENUM.PARTIAL,
          targetVertexId: input.targetVertexId,
          seedOutputs,
          autoRetry: false, // the person in the editor waits for the result
        },
        prepared,
      ),
    );

    await this.enqueueRun(queueDescriptor);
    this.log.log(`enqueuePartial queued flowRun=${run.flowRunId} queue=${tier} target=${input.targetVertexId} seedVertices=${seedOutputs ? Object.keys(seedOutputs).length : 0}`);

    // svc-32-F2 (same pattern): best-effort emit after the job is durably queued.
    try {
      await this.events.sendMessage('run.partial_enqueued', {
        actorUserId: input.actorUserId ?? null,
        flowRunId: run.flowRunId,
        organizationId: run.organizationId,
        targetVertexId: input.targetVertexId,
      });
    } catch (err) {
      this.log.warn(`run.partial_enqueued event failed (run already queued) flowRunId=${run.flowRunId}: ${(err as Error).message}`);
    }

    return run;
  }

  /**
   * Enqueue a SINGLE_VERTEX run: execute exactly `vertexId` — no upstream cone,
   * no incoming edges — seeded from the caller's `inputs`. This backs the
   * editor's "test this node" endpoint
   * (`POST /flows/:flowId/vertices/:vertexId/runs`), which previously tried to
   * execute the component INSIDE svc against `defaultRegistry` (always empty in
   * an svc process, so every componentId 500'd). Per decision D1, svc is not an
   * execution host: the worker is the single execution host, and this method
   * produces a run for it exactly like every other trigger.
   *
   * WHY THE PERSISTED SNAPSHOT IS JUST THE ONE NODE (and not the whole graph
   * with the slicing left to the worker, the way PARTIAL works): the worker's
   * one slicing rule — `sliceUpstream(graph, targetVertexId)` — means
   * "target + transitive ancestors", which is precisely NOT what a single-vertex
   * test run is. Rather than teach the execution host a second, svc-specific
   * slicing mode (which would also mean bumping runner's shared-dto pin just to
   * see this enum), svc hands it a graph that already IS the unit of execution:
   * one node, zero edges. `sliceUpstream` then no-ops over it and the existing
   * worker path produces exactly the right execution. It also keeps the run row
   * internally consistent — `kind`, `targetVertexId`, and `flowSnapshot` all
   * describe the same one vertex — whereas a full snapshot would misrepresent
   * what ran. `TemplateTestRunService` already sets the precedent that svc
   * authors the snapshot rather than always copying `FlowVersion.data` verbatim.
   *
   * With no incoming edges the engine treats the vertex as a ROOT, so
   * `gatherInputsForVertex` merges `rootInputs[vertexId]` over the authored
   * config and skips `{{template}}` resolution entirely — the same semantics the
   * old in-process `Executor.runVertex` call had (it passed no manifest, so it
   * also never resolved templates). Behavior is preserved; only the execution
   * host changed.
   */
  async enqueueSingleVertex(input: EnqueueSingleVertexInput): Promise<FlowRun> {
    this.log.log(`enqueueSingleVertex start org=${input.organizationId} flow=${input.flowId} vertex=${input.vertexId} actor=${input.actorUserId ?? '-'}`);
    const org = await this.orgReadRepo.findOne({
      where: { organizationId: input.organizationId },
    });
    if (!org) throw new NotFoundException(`Organization not found: ${input.organizationId}`);
    assertNotSuspended(org);

    const flow = await this.flowReadRepo.findOne({
      where: { flowId: input.flowId, organizationId: input.organizationId },
    });
    if (!flow) throw new NotFoundException(`Flow not found: ${input.flowId}`);

    if (!flow.isActive) {
      throw new ConflictException({
        code: 'FLOW_DISABLED',
        message: `Flow ${input.flowId} is disabled and cannot be run.`,
      });
    }

    // Editor-facing, like enqueuePartial: run the DRAFT graph so the author
    // tests their work in progress, not what is published to triggers.
    const targetVersionId = flow.draftVersionId ?? flow.publishedVersionId;
    if (!targetVersionId) {
      throw new ConflictException({
        code: 'FLOW_HAS_NO_VERSION',
        message: `Flow ${input.flowId} has no version to run against.`,
      });
    }

    // SECURITY: scope the FlowVersion lookup by organizationId. FlowVersion is
    // not in TENANT_SCOPED_TABLES, so installMissingOrgFilterGuard does not
    // catch a missing predicate here (audit 2026-05-21 svc-Vuln-2).
    const version = await this.flowVersionReadRepo.findOne({
      where: { flowVersionId: targetVersionId, organizationId: input.organizationId },
    });
    if (!version) {
      throw new NotFoundException(`FlowVersion ${targetVersionId} not found.`);
    }

    const node = version.data.nodes.find((n) => n.id === input.vertexId);
    if (!node || node.type !== COMPONENT_NODE_TYPE) {
      throw new BadRequestException({
        code: 'INVALID_VERTEX_TARGET',
        message: `Vertex ${input.vertexId} is not a component node.`,
      });
    }

    // The unit of execution. Every guard below runs against THIS graph rather
    // than the whole flow: only this vertex will execute, so gating on
    // artifacts / KF-tier contributed by vertices that will not run would
    // reject test runs for reasons that cannot apply to them.
    const singleVertexGraph: FlowGraph = {
      ...version.data,
      nodes: [node],
      edges: [],
    };

    assertRunsOnAgent(flow.executionTargetAgentId, singleVertexGraph);

    const artifactValidation = await this.artifactValidation.validateForEnqueue(singleVertexGraph, null);
    if (artifactValidation.errors.length > 0) {
      throw new UnprocessableEntityException({
        code: 'ARTIFACT_VALIDATION_FAILED',
        message: 'Vertex references artifacts that cannot be resolved',
        errors: artifactValidation.errors,
      });
    }

    // The credits gate is graph-independent — a single-vertex test run still
    // consumes compute time. ADMISSION → 'deny', same as enqueue(): the vertex
    // has not executed yet. Runs AFTER the deterministic local guards above
    // (invalid-target, KF-tier, artifact) so those cheap rejections never pay a
    // token-svc round-trip (roulette F2).
    await this.budgetGate.assertCreditsAvailable(input.organizationId, 'deny');

    // Offload BEFORE the transaction opens (runsenq-3), consistent with enqueue().
    // A single-vertex test seeds from caller-supplied inputs, which can be large.
    const singleVertexInputs = { [input.vertexId]: input.inputs ?? {} };
    const prepared = await this.prepareRunPayload(input.organizationId, singleVertexInputs, flow.executionTargetAgentId);

    const { run, queueDescriptor } = await this.dataSource.transaction((em) =>
      this.kickoffWithinTransaction(
        em,
        {
          organizationId: input.organizationId,
          flowId: input.flowId,
          triggeredBy: RunTriggerENUM.MANUAL_UI,
          triggerId: null,
          actorUserId: input.actorUserId,
          // Vertex-keyed, matching every other seeded-root path (webhook / schedule /
          // FlowInputTrigger): the engine's root-vertex branch looks the seed up
          // strictly as `rootInputs[vertex.id]`.
          inputs: singleVertexInputs,
          priorityTier: input.priorityTier ?? org.runsPriorityTier,
          // A test execution gets exactly ONE attempt. The caller is a human
          // blocking on a synchronous HTTP response, so a silent retry would only
          // burn their deadline (and re-fire any side effect the component has).
          maxRetries: 0,
          autoRetry: false,
          timeoutSeconds: input.timeoutSeconds,
          flowSnapshot: singleVertexGraph,
          flowVersionId: targetVersionId,
          executionTargetAgentId: flow.executionTargetAgentId ?? null,
          kind: FlowRunKindENUM.SINGLE_VERTEX,
          targetVertexId: input.vertexId,
        },
        prepared,
      ),
    );

    await this.enqueueRun(queueDescriptor);
    this.log.log(`enqueueSingleVertex queued flowRun=${run.flowRunId} vertex=${input.vertexId}`);

    try {
      await this.events.sendMessage('run.single_vertex_enqueued', {
        actorUserId: input.actorUserId ?? null,
        flowRunId: run.flowRunId,
        organizationId: run.organizationId,
        targetVertexId: input.vertexId,
      });
    } catch (err) {
      this.log.warn(`run.single_vertex_enqueued event failed (run already queued) flowRunId=${run.flowRunId}: ${(err as Error).message}`);
    }

    return run;
  }

  async previewReuse(input: PreviewReuseInput): Promise<PreviewReuseResult> {
    const flow = await this.flowReadRepo.findOne({
      where: { flowId: input.flowId, organizationId: input.organizationId },
    });
    if (!flow) throw new NotFoundException(`Flow not found: ${input.flowId}`);

    // Use draft version for partial run preview (editing-loop concern).
    const targetVersionId = flow.draftVersionId ?? flow.publishedVersionId;
    if (!targetVersionId) {
      return { reusable: [], mustReExecute: [], lastRunAt: null };
    }

    const version = await this.flowVersionReadRepo.findOne({
      where: { flowVersionId: targetVersionId, organizationId: input.organizationId },
    });
    if (!version) {
      return { reusable: [], mustReExecute: [], lastRunAt: null };
    }

    const graphData = version.data;

    const node = graphData.nodes.find((n) => n.id === input.targetVertexId);
    if (!node || node.type !== COMPONENT_NODE_TYPE) {
      throw new BadRequestException({ code: 'INVALID_PARTIAL_TARGET', message: `Vertex is not a component` });
    }

    // 1. Compute upstream subgraph (BFS over edges)
    const upstream = new Map<string, string[]>();
    for (const n of graphData.nodes) upstream.set(n.id, []);
    for (const e of graphData.edges) {
      upstream.get(e.target)?.push(e.source);
    }
    const subgraphIds = new Set<string>();
    const queue: string[] = [input.targetVertexId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (subgraphIds.has(id)) continue;
      subgraphIds.add(id);
      for (const u of upstream.get(id) ?? []) queue.push(u);
    }

    // 2. Compute current hashes for component nodes in the subgraph
    const currentHashes: Record<string, string> = {};
    for (const id of subgraphIds) {
      const n = graphData.nodes.find((node) => node.id === id);
      if (!n || n.type !== COMPONENT_NODE_TYPE) continue;
      const data = (n.data ?? {}) as Record<string, unknown>;
      const componentId = typeof data.componentId === 'string' ? data.componentId : undefined;
      if (!componentId) continue;
      const manifest = MANIFEST_BY_ID.get(componentId);
      if (!manifest) continue;
      const manifestVersion = String(manifest.version);
      const incoming = graphData.edges
        .filter((e) => e.target === id)
        .map((e) => ({
          fromVertexId: e.source,
          fromOutputName: e.sourceHandle ?? 'out',
          toInputName: e.targetHandle ?? 'in',
        }));
      currentHashes[id] = computeVertexConfigHash({ componentId, manifestVersion, data }, incoming);
    }

    // 3. Query recent successful FlowRuns for this flow. vertexConfigHashes +
    //    result are select:false (H5); the per-vertex walk-back below reads
    //    both off each row, so addSelect them back.
    const recentRuns = await this.runsReadRepo
      .createQueryBuilder('run')
      .where('run.flowId = :flowId', { flowId: input.flowId })
      .andWhere('run.organizationId = :orgId', { orgId: input.organizationId })
      .andWhere('run.status = :status', { status: RunStatusENUM.SUCCEEDED })
      // A SINGLE_VERTEX run is never a valid reuse source. Its vertexConfigHash
      // matches (same component, same config, same declared incoming edges), but
      // its output was produced from inputs a human typed into the editor rather
      // than from the real upstream — reusing it would silently seed a partial
      // run with fabricated data that looks authentic.
      .andWhere('run.kind != :singleVertexKind', { singleVertexKind: FlowRunKindENUM.SINGLE_VERTEX })
      .addSelect(['run.vertexConfigHashes', 'run.result'])
      .orderBy('run.enqueuedAt', 'DESC')
      .take(RECENT_RUN_LIMIT)
      .getMany();

    // 4. Per-vertex walk-back: find the most recent run with a matching hash + output
    //    A hash is that of the vertex alone. An output also comes from what is above the vertex, so
    //    the run must have had all of that as it is now, too: after A was changed and run on its own,
    //    B of an older run still has its hash, but was made from the old A (svc-097-02).
    const madeAsNow = (r: FlowRun, id: string): boolean => {
      const seen = new Set<string>();
      const open = [id];
      for (let v = open.pop(); v !== undefined; v = open.pop()) {
        if (seen.has(v)) continue;
        seen.add(v);
        if (r.vertexConfigHashes?.[v] !== currentHashes[v]) return false;
        open.push(...(upstream.get(v) ?? []));
      }
      return true;
    };
    const candidateByVertex = new Map<string, { run: FlowRun; output: unknown; masked: MaskedOutput | undefined }>();
    for (const id of subgraphIds) {
      if (!currentHashes[id]) continue;
      for (const r of recentRuns) {
        const result = r.result as { outputs?: Record<string, unknown>; maskedOutputs?: MaskedOutput[] } | null;
        const ro = result?.outputs?.[id];
        if (ro !== undefined && madeAsNow(r, id)) {
          // A step that failed there, and was handled, is to run again (runner-157-05).
          if (typeof ro === 'object' && ro !== null && Object.hasOwn(ro, ERROR_OUTPUT_HANDLE)) break;
          candidateByVertex.set(id, { run: r, output: ro, masked: result?.maskedOutputs?.find((m) => m.vertexId === id) });
          break;
        }
      }
    }

    // 5. Transitive invalidation
    const order = topoOrderSubgraph(subgraphIds, upstream);
    const reusableSet = new Set<string>();
    for (const id of order) {
      if (id === input.targetVertexId) continue;
      const ancestorsInSubgraph = (upstream.get(id) ?? []).filter((a) => subgraphIds.has(a));
      const ancestorsReusable = ancestorsInSubgraph.every((a) => reusableSet.has(a));
      if (ancestorsReusable && candidateByVertex.has(id)) reusableSet.add(id);
    }

    // 5b. What a saved output lacks, because it was a live connection, a file or another secret, is made
    //     again when a step that runs needs it. The worker decides it by the same function (runner-157-05).
    const cone = sliceToUpstreamCone(graphData, input.targetVertexId);
    const engineGraph = mapFlowDataToEngineGraph({ ...cone, nodes: cone.nodes.filter((n) => n.type === COMPONENT_NODE_TYPE) });
    const makeAgain = (): boolean => {
      const saved = Object.fromEntries([...reusableSet].map((id) => [id, candidateByVertex.get(id)!.output]));
      const again = savedOutputsToMakeAgain(engineGraph, saved, (type) => {
        const manifest = MANIFEST_BY_ID.get(type);
        return manifest && { manifest, repeatSafety: mayMakeAgain(manifest, (id) => MANIFEST_BY_ID.get(id)) };
      });
      for (const id of again) reusableSet.delete(id);
      return again.size > 0;
    };
    makeAgain();

    // 5c. A masked output is good enough to show, but not for a step that runs. One that
    //     may be repeated runs again, on its own; for others the run is refused.
    const dataOf = new Map(graphData.nodes.map((n) => [n.id, JSON.stringify(n.data ?? null)]));
    const isNeeded = (id: string): boolean => [...subgraphIds].some((other) => !reusableSet.has(other) && ((upstream.get(other) ?? []).includes(id) || dataOf.get(other)?.includes(id)));
    let needsMaskedOutputs: string[];
    // Again when one more step runs than before, for that one can need both kinds.
    do {
      needsMaskedOutputs = [];
      // From the target back: what runs again needs its own inputs.
      for (const id of order.toReversed()) {
        const masked = reusableSet.has(id) ? candidateByVertex.get(id)?.masked : undefined;
        if (!masked || !isNeeded(id)) continue;
        if (masked.mayRepeat) reusableSet.delete(id);
        else needsMaskedOutputs.push(id);
      }
    } while (makeAgain());

    const reusable = [...reusableSet];
    const mustReExecute = [...subgraphIds].filter((id) => !reusableSet.has(id));

    // 6. Build seedOutputs + lastRunAt, and decide lineage.
    //
    // `primarySourceRunId` becomes the partial run's `parentFlowRunId` — a
    // single-value FK meaning "the ONE prior run this run descends from" (see
    // FlowRun.parentFlowRunId and RunsChainService, which treats it as a one-hop
    // parent in the rerun chain). The per-vertex walk-back in step 4 picks each
    // reusable vertex's source run INDEPENDENTLY, so seedOutputs can legitimately
    // draw from several distinct prior runs. When it spans >1 run, no single id
    // can represent that provenance without misattributing the others, so we
    // record NONE (parentFlowRunId stays null) rather than the arbitrary
    // most-recent contributor. When every reused output comes from one run, that
    // run is an honest single parent and is recorded. The seeded outputs
    // themselves are individually correct in both cases — only the lineage
    // attribution changes.
    const seedOutputs: Record<string, unknown> = {};
    let lastRunAt: Date | null = null;
    const contributingRunIds = new Set<string>();
    for (const id of reusable) {
      const cand = candidateByVertex.get(id)!;
      seedOutputs[id] = cand.masked ? { ...(cand.output as object), [MASKED_SEED]: true } : cand.output;
      contributingRunIds.add(cand.run.flowRunId);
      if (!lastRunAt || cand.run.enqueuedAt > lastRunAt) {
        lastRunAt = cand.run.enqueuedAt;
      }
    }
    const primarySourceRunId = contributingRunIds.size === 1 ? [...contributingRunIds][0] : undefined;

    return {
      reusable,
      mustReExecute,
      lastRunAt,
      seedOutputs: reusable.length ? seedOutputs : undefined,
      primarySourceRunId,
      ...(needsMaskedOutputs.length > 0 ? { needsMaskedOutputs } : {}),
    };
  }

  /**
   * Everything except credits that decides whether a trigger may start a run of
   * the PUBLISHED version. Reports instead of throwing. Shared by the schedule
   * poller and {@link messageTriggerBlockReason}.
   */
  private async resolvePublishedForTrigger(
    em: EntityManager,
    organizationId: string,
    flowId: string,
    vertexId: string,
  ): Promise<{ ok: true; org: Organization; flow: Flow & { publishedVersionId: string }; version: FlowVersion } | { ok: false; reason: string }> {
    const org = await em.getRepository(Organization).findOne({ where: { organizationId } });
    if (!org) return { ok: false, reason: 'ORG_NOT_FOUND' };
    if (org.isActive === false) return { ok: false, reason: ORG_SUSPENDED.code };

    const flow = await em.getRepository(Flow).findOne({ where: { flowId, organizationId } });
    if (!flow) return { ok: false, reason: 'FLOW_NOT_FOUND' };

    if (!flow.isActive) return { ok: false, reason: 'FLOW_DISABLED' };

    if (!flow.publishedVersionId) return { ok: false, reason: 'FLOW_NOT_PUBLISHED' };

    const version = await em.getRepository(FlowVersion).findOne({ where: { flowVersionId: flow.publishedVersionId, organizationId } });
    if (!version) return { ok: false, reason: 'FLOW_VERSION_MISSING' };

    // Empty-graph / stale-trigger-vertex guardrail (bug 1c root cause): triggers
    // are provisioned from the DRAFT on save (TriggerSyncService.rebuildForFlow),
    // but scheduled runs execute the PUBLISHED version — the two can diverge (a
    // flow with steps only in the draft, or a schedule node deleted/recreated in
    // the draft before publish). Firing against either produces a run that fails
    // instantly at the runner with EMPTY_GRAPH/SOURCE_EMPTY and no vertex results.
    // Non-throwing (same skip-reason pattern as every other check here) so a
    // misconfigured schedule doesn't roll back the poller's claim transaction.
    const publishedNodes = version.data?.nodes ?? [];
    if (publishedNodes.length === 0) return { ok: false, reason: 'PUBLISHED_GRAPH_EMPTY' };
    if (!publishedNodes.some((n) => n.id === vertexId)) return { ok: false, reason: 'TRIGGER_VERTEX_NOT_PUBLISHED' };

    // KF-tier / on-prem guardrail: a KF-tier LLM vertex resolves JIT platform
    // credentials only the cloud worker can reach — never fire a scheduled run
    // for that combination. Non-throwing (same skip-reason pattern as every
    // other check here) so a misconfigured schedule doesn't roll back the
    // poller's claim transaction; kickoffWithinTransaction still backstops this
    // for any caller that skips resolveScheduledKickoffInput's gate.
    const notOnAgent = whyNotOnAgent(flow.executionTargetAgentId, version.data);
    if (notOnAgent) return { ok: false, reason: notOnAgent.code };

    // Artifact-destination guardrail: a scheduled run pointed at a destination
    // the target runner can't service (e.g. LOCAL_FS on a cloud runner) would
    // enqueue and then fail at the worker. Same non-throwing skip-reason
    // discipline as the KF-tier gate above — so a misconfigured schedule skips
    // the tick rather than throwing and rolling back the poller's claim
    // transaction into a hot re-fire loop. kickoffWithinTransaction still
    // backstops this by THROWING for any caller that skips this gate. Runs
    // before the network budget gate (a cheap, deterministic local check).
    // Inert in Phase 1 (LOCAL_FS blocked at the DTO layer).
    const scheduledArtifactValidation = await this.artifactValidation.validateForEnqueue(version.data, null);
    if (scheduledArtifactValidation.errors.length > 0) {
      return { ok: false, reason: 'ARTIFACT_DESTINATION_UNSUPPORTED' };
    }

    // kickoffWithinTransaction would throw this. Known beforehand, a schedule skips
    // its tick and a queue trigger leaves its messages where they are.
    const refusal = await runRefusal(em, organizationId, version.data, flow.executionTargetAgentId);
    if (refusal) return { ok: false, reason: refusal.code };

    return { ok: true, org, flow: { ...flow, publishedVersionId: flow.publishedVersionId }, version };
  }

  /**
   * The credits gate of enqueue() for callers that report rather than throw: null
   * when the organization may start a run, otherwise the reason it may not.
   *
   * ADMISSION → 'deny' (SVC-SEC-054 ruling #18): nothing has been minted yet. The
   * refusals get DISTINCT reasons, because they need opposite handling:
   *  - BUDGET_CHECK_UNAVAILABLE: token-svc gave no answer. Nobody chose that, so
   *    the caller must keep the work and ask again.
   *  - SUBSCRIPTION_INACTIVE (runsenq-5): blockedBy=BILLING, a suspended or ended
   *    subscription, not an exhausted balance.
   *  - OVER_BUDGET: the balance is exhausted, and any other rejection.
   */
  async creditBlockReason(organizationId: string): Promise<'BUDGET_CHECK_UNAVAILABLE' | 'SUBSCRIPTION_INACTIVE' | 'OVER_BUDGET' | null> {
    try {
      await this.budgetGate.assertCreditsAvailable(organizationId, 'deny');
      return null;
    } catch (err) {
      if (err instanceof BudgetGateUnavailableException) return 'BUDGET_CHECK_UNAVAILABLE';
      if (err instanceof BudgetExceededException && (err.getResponse() as { blockedBy?: TokenBudgetBlockerENUM }).blockedBy === TokenBudgetBlockerENUM.BILLING) {
        return 'SUBSCRIPTION_INACTIVE';
      }
      return 'OVER_BUDGET';
    }
  }

  /**
   * Why a message trigger may not start runs right now, or null when it may. The
   * poll dispatcher asks this BEFORE it takes messages from the customer's queue:
   * a message that cannot get a run is safest where it is. Receiving it anyway
   * would use up its delivery attempts and push it to the dead-letter queue.
   */
  async messageTriggerBlockReason(organizationId: string, flowId: string, vertexId: string): Promise<string | null> {
    const admission = await this.resolvePublishedForTrigger(this.dataSource.manager, organizationId, flowId, vertexId);
    return admission.ok ? this.creditBlockReason(organizationId) : admission.reason;
  }

  /** Whether this run was created. Reads the writer: a replica may lag behind the commit. */
  async runExists(organizationId: string, flowRunId: string): Promise<boolean> {
    return this.runsRepo.existsBy({ flowRunId, organizationId });
  }

  /**
   * Read-only resolution for the scheduler: resolve the PUBLISHED version, gate on
   * isActive + published-graph-non-empty + trigger-vertex-published + KF-tier +
   * artifact-destination + interface, and build the KickoffTransactionInput. Returns a
   * skip reason for every EXPECTED non-fire — it never throws on those, so a
   * misconfigured flow does not roll back the poller's claim transaction.
   *
   * It does NOT check credits. That is a network call, and this method runs while
   * the claim holds a row lock and a writer connection (svc-115-02). The caller
   * asks {@link creditBlockReason} before it opens the transaction.
   *
   * The poller calls this inside its own claim transaction, then calls
   * kickoffWithinTransaction(em, input) itself after confirming fire===true.
   */
  async resolveScheduledKickoffInput(
    em: EntityManager,
    organizationId: string,
    flowId: string,
    triggerId: string,
    tierOverride: RunPriorityTierENUM | undefined,
    scheduledFor: Date,
    timezone: string,
    vertexId: string,
  ): Promise<{ fire: true; input: KickoffTransactionInput } | { fire: false; reason: string }> {
    const admission = await this.resolvePublishedForTrigger(em, organizationId, flowId, vertexId);
    if (!admission.ok) return { fire: false, reason: admission.reason };
    const { org, flow, version } = admission;

    // If the flow declares a typed I/O contract, verify that a schedule-triggered
    // run (which carries no caller-supplied inputs) can satisfy it with defaults only.
    //
    // Scoped to graphs that ACTUALLY carry the FlowInputTrigger vertex: the declared
    // contract only has a consumer if that vertex is published. A stamped `callable`
    // interface over a graph with no trigger node (the same legacy/pruned case
    // `enqueue` carves out) seeds nothing and fails nothing, so skipping the fire
    // there silently disables the schedule for no reason.
    //
    // Deliberately NOT dropped for the dual-trigger case, unlike `enqueue`'s
    // firing-trigger gate: a schedule fire seeds only its own vertex, but the
    // executor runs EVERY in-degree-0 vertex, so a co-resident FlowInputTrigger
    // executes unseeded and throws on its required fields. Skipping is cheaper and
    // far more legible than minting a run guaranteed to fail on every tick.
    const scheduledFlowInputTriggerVertexId = findFlowInputTriggerVertexId(version.data);
    if (scheduledFlowInputTriggerVertexId && version.flowInterface?.callable) {
      // Same derivability predicate the MCP eligibility/toolset paths use, so a
      // flow that went dark because its stamped interface no longer derives
      // reports the one reason everywhere (FLOWIO-TYPES-FU b/f).
      const derived = deriveFlowInputSchema(version.flowInterface);
      if (!derived.ok) return { fire: false, reason: 'FLOW_INTERFACE_SCHEMA_ERROR' };
      if (!derived.zod.safeParse({}).success) return { fire: false, reason: 'INTERFACE_REQUIRES_INPUTS' };
    }

    const tier = tierOverride ?? org.runsPriorityTier;
    const input: KickoffTransactionInput = {
      organizationId,
      flowId,
      triggeredBy: RunTriggerENUM.SCHEDULE,
      triggerId,
      inputs: { [vertexId]: { scheduledFor: scheduledFor.toISOString(), timezone } },
      priorityTier: tier,
      maxRetries: 3,
      flowSnapshot: version.data,
      flowVersionId: flow.publishedVersionId,
      executionTargetAgentId: flow.executionTargetAgentId ?? null,
    };
    return { fire: true, input };
  }

  private queueForTier(tier: RunPriorityTierENUM): Queue {
    switch (tier) {
      case RunPriorityTierENUM.HIGH:
        return this.highQueue;
      case RunPriorityTierENUM.LOW:
        return this.lowQueue;
      case RunPriorityTierENUM.DEFAULT:
      default:
        return this.defaultQueue;
    }
  }
}

/** True iff `obj` is a plain object whose only own enumerable key is `key`. */
function isSoleKeyedBy(obj: Record<string, unknown>, key: string): boolean {
  const keys = Object.keys(obj);
  return keys.length === 1 && keys[0] === key;
}

/**
 * Topological sort of a subgraph, restricted to the given node ids.
 * Returns nodes in processing order (ancestors before descendants).
 */
function topoOrderSubgraph(ids: ReadonlySet<string>, upstream: ReadonlyMap<string, string[]>): string[] {
  const downstream = new Map<string, string[]>();
  for (const id of ids) downstream.set(id, []);
  for (const id of ids) {
    for (const u of upstream.get(id) ?? []) {
      if (ids.has(u)) downstream.get(u)!.push(id);
    }
  }
  const indeg = new Map<string, number>();
  for (const id of ids) {
    indeg.set(id, (upstream.get(id) ?? []).filter((a) => ids.has(a)).length);
  }
  const queue: string[] = [...ids].filter((id) => indeg.get(id) === 0);
  const out: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    out.push(id);
    for (const d of downstream.get(id) ?? []) {
      const next = (indeg.get(d) ?? 0) - 1;
      indeg.set(d, next);
      if (next === 0) queue.push(d);
    }
  }
  return out;
}
