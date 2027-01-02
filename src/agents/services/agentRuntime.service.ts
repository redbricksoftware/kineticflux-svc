// svc/src/agents/services/agentRuntime.service.ts
import { ForbiddenException, Inject, Injectable, Logger, NotFoundException, ConflictException, GoneException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource, IsNull, LessThanOrEqual } from 'typeorm';
import type { Redis } from 'ioredis';
import type { FlowGraph, RunEvent, RunTerminalDto } from '@kineticflux/shared-dto';
import type { CreditVerdictDTO } from '@redbricksoftware/token-svc-sdk/types';
import { BillingModeENUM } from '@redbricksoftware/token-svc-sdk/types';
import {
  Agent,
  FlowRun,
  Flow,
  FlowVersion,
  Organization,
  RunStatusENUM,
  RunSnapshotDto,
  RunSnapshotFlowRunDto,
  RunSnapshotFlowDto,
  RunSnapshotActorContextDto,
  RunSnapshotLimitsDto,
  SCHEMA_VALIDATE_TIMEOUT_MS_SETTING_KEY,
  SCHEMA_VALIDATE_TIMEOUT_MS_DEFAULT,
  clampSchemaValidateTimeoutMs,
} from '@kineticflux/shared-dto';
import type { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import type { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import type { AgentContext } from './agentAuth.service.js';
import { MAX_RUN_ATTEMPTS } from '../../runs/dto/enqueueRun.dto.js';
import { FLOW_NOT_DELETED } from '../../runs/services/runsOfDeletedFlows.js';
import { liveGraph } from '../../flows/liveGraph.js';
import { sliceToUpstreamCone } from '../../runs/upstreamCone.util.js';
import { inPlaceOf, isRunCancelRequested, whoCancelledRun } from '../../shared/runCancelRequest.js';
import { SHARED_REDIS_CLIENT } from '../../shared/shared.constants.js';
import { runEnded } from '../../runs/runTerminalEvent.js';
import { mapStatusToEventName } from '../../runs/runStatusEvent.util.js';
import { onlyClaimable, ORG_SUSPENDED } from '../../runs/services/runAdmission.js';
import { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../../connectors/internal/credentials/envelope.js';
import { RUN_EVENTS_STREAM_KEY, RUN_EVENTS_STREAM_MAXLEN } from '../../runEvents/runEvents.constants.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { requireRatioEnv } from '../../shared/config/requireRatioEnv.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';
import { withStorableText } from '../../shared/storableText.js';
import { buildRunAssignedPayload, type RunAssignedPayload } from './runAssigned.payload.js';
import { hideSecretsInValue } from '../../assist/tools/mutation/config-secrets.js';
import { findWithReplicaFallback } from '../../shared/db/findWithReplicaFallback.js';
import { announceAgentChange } from '../agentChanges.js';
import { withValidMasks } from '../../runs/maskedOutputs.util.js';
import { cleanAndCut } from '../../shared/cleanAndCut.js';
import { agentSecretsProblem, notEnrolled, secretsOfRun } from '../agentSecretsPolicy.js';

export const AGENT_STREAM_REDIS_CLIENT = 'AGENT_STREAM_REDIS_CLIENT';

/**
 * Cap on runs returned by one `GET /agent/runs/assigned` reconciliation call.
 *
 * Matches `AgentDispatcherService.SWEEP_BATCH_LIMIT` deliberately: this endpoint
 * answers the same question the dispatch sweep asks, for one agent. An agent
 * whose backlog exceeds the cap gets the oldest 200 now and the rest from the
 * cloud sweep's next tick — the sweep remains the backstop, so a truncated list
 * delays runs, it never loses them. No cursor: the runner does not page (it
 * dispatches what it can hold and drops the rest at its own slot check anyway).
 */
export const AGENT_ASSIGNED_RUNS_LIMIT = 200;

// Maximum number of artifact records the agent may submit in one batch (mirrors
// the agent-side concurrency model; keeps the write bounded).
const MAX_ARTIFACTS_BATCH = 50;

// Maximum number of log events in one batch POST.
const MAX_LOG_BATCH = 100;

// Size caps on log message and details/meta fields (defence-in-depth against
// an agent POSTing a 1-MB error string).
const MAX_LOG_MESSAGE_BYTES = 1024;
const MAX_LOG_META_BYTES = 4096;

// Shallow-structure caps on meta (LOW-2 DoS guard): reject deeply-nested objects
// and wide key sets before the 4KB serialization cap can be reached.
const MAX_META_DEPTH = 5;
const MAX_META_KEYS = 50;

// Caps on terminal result/error payloads (svc-01-F7): an agent can POST arbitrarily
// large/deep objects; we normalize before persisting to prevent DB row bloat and
// JSON column DoS. Allow deeper/wider structures than meta since result payloads
// are legitimate flow outputs, but still bound them.
const MAX_RESULT_DEPTH = 10;
const MAX_RESULT_KEYS = 200;
const MAX_RESULT_BYTES = 64 * 1024; // 64 KB

// MAXLEN cap for XADD — matches the worker's stream config; best-effort stream
// (no exact trimming, so actual length may be slightly above this value).

/**
 * FLUX-UX-1 C2: the fail-open verdict substituted when token-svc cannot be
 * reached. Same shape and rationale as the internal route's ALLOW
 * (`budget/controllers/internalBudget.controller.ts`) — a degraded check reads
 * as "nothing to enforce", never as a healthy org with credits to spend.
 */
const AGENT_BUDGET_ALLOW: CreditVerdictDTO = {
  configured: false,
  canProceed: true,
  blockedBy: null,
  boundWindow: null,
  billingMode: BillingModeENUM.PREPAID,
  allotmentCredits: '0',
  grantedCredits: '0',
  spentCredits: '0',
  remainingCredits: '0',
  overageCapCredits: null,
  effectiveLimitCredits: '0',
};

// CANCELLED is included so an agent cannot overwrite a server-initiated
// cancellation with SUCCEEDED/FAILED/TIMED_OUT. AGENT_REPORTABLE_TERMINAL_STATUSES
// (below) is the orthogonal gate that prevents agents from reporting a CANCELLED
// nobody asked for; TERMINAL_STATUSES is the idempotent early-return guard.
const TERMINAL_STATUSES: ReadonlySet<string> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);

/**
 * Statuses an agent may self-report via the terminal endpoint.
 *
 * CANCELLED is not one of them: an agent reporting it unasked would mask the real
 * outcome. It is accepted only for a run whose cancel was requested through the
 * cancel endpoint, which the agent learns from its heartbeat. (svc-003-04)
 */
const AGENT_REPORTABLE_TERMINAL_STATUSES: ReadonlySet<string> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT]);

// Number(env)-fail-open sweep: `parseInt(env ?? default, 10)` fails OPEN — a
// typo yields NaN, which would silently corrupt the retry backoff schedule.
// Refuse to boot on a bad operator-set value instead.
const RETRY_BASE_DELAY_S = requirePosIntEnv('WORKER_AGENT_RETRY_BASE_DELAY_S', process.env.WORKER_AGENT_RETRY_BASE_DELAY_S, 30);
const RETRY_CEILING_S = requirePosIntEnv('WORKER_AGENT_RETRY_CEILING_S', process.env.WORKER_AGENT_RETRY_CEILING_S, 1800);
// WORKER_RETRY_JITTER_RATIO is a 0..1 ratio, not a positive integer, so it uses
// the bounded-float sibling of requirePosIntEnv. Same fail-closed contract: a
// typo (→ NaN) or an out-of-[0,1) value throws at construction rather than
// silently corrupting the backoff (a NaN jitter → Invalid Date retryAvailableAt).
const RETRY_JITTER_RATIO = requireRatioEnv('WORKER_RETRY_JITTER_RATIO', process.env.WORKER_RETRY_JITTER_RATIO, 0.25);

/**
 * What the snapshot's `flowRun` carries beyond shared-dto's RunSnapshotFlowRunDto.
 * Present only on a run that reuses outputs of an earlier one. An agent that
 * predates them ignores them and re-executes the reused vertices. (svc-003-02)
 */
interface SnapshotReuseFields {
  seedOutputs?: Record<string, unknown>;
  parentFlowRunId?: string;
}

@Injectable()
export class AgentRuntimeService {
  private readonly logger = new Logger(AgentRuntimeService.name);

  constructor(
    @InjectRepository(FlowRun) private readonly flowRuns: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly flowRunsRead: Repository<FlowRun>,
    @InjectRepository(Flow, 'read') private readonly flowsRead: Repository<Flow>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly events: KFEventEmitterV2,
    private readonly gate: BudgetGate,
    private readonly artifactService: RunArtifactService,
    private readonly connectorCredentials: ConnectorInstanceInternalService,
    @Inject(AGENT_STREAM_REDIS_CLIENT) private readonly streamRedis: Redis,
    private readonly platformSettings: PlatformSettingsService,
    @Inject(SHARED_REDIS_CLIENT) private readonly sharedRedis: Redis,
    private readonly payloadOffload: PayloadOffloadService,
  ) {}

  // ---------------------------------------------------------------------------
  // resolveRunOrg — security-critical: validates run belongs to agent's org
  // ---------------------------------------------------------------------------

  private async resolveRunOrg(flowRunId: string, agentCtx: AgentContext): Promise<string> {
    const flowRun = await findWithReplicaFallback('agent_run_owner', this.flowRunsRead, this.flowRuns, (repo) =>
      repo.findOne({
        where: {
          flowRunId,
          executionTargetAgentId: agentCtx.agentId,
          organizationId: agentCtx.organizationId,
        },
        select: { flowRunId: true, organizationId: true },
      }),
    );
    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }
    return flowRun.organizationId;
  }

  // ---------------------------------------------------------------------------
  // resolvePinnedGraphData — SVC-BUG-003
  // ---------------------------------------------------------------------------

  /**
   * Resolve the graph JSON a run should execute against.
   *
   * FlowRun pins the exact graph a run was created against via two
   * mechanisms — `flowVersionId` (FK) and the immutable `flowSnapshot`
   * ("Snapshot of the flow graph at enqueue time so the run is immutable to
   * subsequent edits", shared-dto flowRun.entity.ts). The worker's
   * FlowRunRepository.load() path already reads flowSnapshot; this mirrors
   * that for the agent runtime path, which previously re-resolved
   * `flow.publishedVersionId ?? flow.draftVersionId` — the flow's CURRENT
   * live version — discarding both pins. That let a publish/edit between
   * enqueue and the agent's fetch swap the executed graph out from under an
   * in-flight run, and desynced the resolve-credentials run-reference gate
   * (extractConnectorInstanceIdsForRun) from the graph the run actually
   * contains.
   *
   * Priority order:
   *  1. `flowRun.flowSnapshot` — always present (NOT NULL column since
   *     InitialSchema); the authoritative pinned graph.
   *  2. `flowRun.flowVersionId` — FK-pinned FlowVersion row; defensive
   *     fallback only, in case a row's snapshot is ever empty.
   *  3. The flow's live `publishedVersionId ?? draftVersionId` — legacy
   *     fallback for pre-versioning runs, where flowVersionId is documented
   *     as null ("null for pre-versioning runs").
   *
   * `flow` may be passed when the caller already has it (getSnapshot) to
   * avoid a redundant read; otherwise it is loaded lazily, only if the
   * legacy branch is reached.
   */
  private async resolvePinnedGraphData(flowRun: Pick<FlowRun, 'flowId' | 'organizationId' | 'flowVersionId' | 'flowSnapshot'>, flow?: Pick<Flow, 'publishedVersionId' | 'draftVersionId'> | null): Promise<unknown> {
    if (flowRun.flowSnapshot && typeof flowRun.flowSnapshot === 'object' && Object.keys(flowRun.flowSnapshot).length > 0) {
      return flowRun.flowSnapshot;
    }

    if (flowRun.flowVersionId) {
      const version = await this.ds.manager.findOne(FlowVersion, {
        where: { flowVersionId: flowRun.flowVersionId },
        select: { flowVersionId: true, data: true },
        comment: '@cross-org: flow version data by FK ID — run row already org-scoped',
      });
      return version?.data ?? null;
    }

    // Legacy pre-versioning run: flowVersionId is null and the (normally
    // always-present) flowSnapshot was empty. Fall back to the flow's live
    // version.
    const resolvedFlow =
      flow ??
      (await this.flowsRead.findOne({
        where: { flowId: flowRun.flowId, organizationId: flowRun.organizationId },
        select: { publishedVersionId: true, draftVersionId: true },
      }));
    const versionId = resolvedFlow?.publishedVersionId ?? resolvedFlow?.draftVersionId;
    if (!versionId) {
      return null;
    }

    const version = await this.ds.manager.findOne(FlowVersion, {
      where: { flowVersionId: versionId },
      select: { flowVersionId: true, data: true },
      comment: '@cross-org: flow version data by FK ID — parent Flow already org-scoped',
    });
    return version?.data ?? null;
  }

  // ---------------------------------------------------------------------------
  // listAssignedRuns — reconnect reconciliation (RW-RECON)
  // ---------------------------------------------------------------------------

  /**
   * Every run currently assigned to THIS agent that it has not yet acknowledged.
   *
   * WHY THIS EXISTS. Dispatch is a PUSH: `RunsEnqueueService` NOTIFYs
   * `agent_run_pending` and `AgentDispatcherService.dispatchToAgent` writes a
   * `run-assigned` frame down the agent's SSE stream. A frame written while the
   * agent is disconnected is simply lost — SSE has no replay and svc keeps no
   * per-agent outbox — so an agent that reconnects after an outage learns
   * nothing about the runs it was handed meanwhile. Until now the only recovery
   * was the 30 s dispatch sweep on the pod holding the new stream, which is why
   * the runner's own "No slots available — discarding (sweeper will retry)"
   * leans on a cloud sweeper. The agent asks for its own backlog on connect
   * instead. (resilience audit 2026-08-18-runner §4 gap 15)
   *
   * WHAT COUNTS AS UNACKNOWLEDGED: `status = QUEUED`. Claiming a run is exactly
   * the QUEUED→RUNNING CAS in {@link claimStart}, so QUEUED *is* the
   * not-yet-acknowledged state and every other status is either terminal or
   * already owned by someone. A RUNNING run is deliberately EXCLUDED: after an
   * agent restart its local in-flight set is empty, so re-listing one would send
   * the agent to `POST /start`, which answers 409 and drops it — noise, not
   * recovery. Runs abandoned mid-execution are the stale-heartbeat reconciler's
   * job, not this endpoint's.
   *
   * The `retryAvailableAt` predicate mirrors `sweepPendingRuns` exactly: a run
   * backing off between retry attempts is assigned but NOT yet due, and handing
   * it to the agent early would have it claim-and-run ahead of its own backoff.
   *
   * Read-only and idempotent — no CAS, no slot accounting, no status write. The
   * agent may call it on every reconnect; the worst it can do is re-dispatch a
   * run it already holds, which its own in-flight de-dup drops.
   *
   * Org-scoped by `agentCtx.organizationId` AND filtered to `agentCtx.agentId`,
   * both from the verified session bearer — never from the request — so an agent
   * can only ever enumerate its own assignments within its own org.
   */
  async listAssignedRuns(agentCtx: AgentContext): Promise<{ items: RunAssignedPayload[] }> {
    const now = new Date();
    const assignment = {
      organizationId: agentCtx.organizationId,
      executionTargetAgentId: agentCtx.agentId,
      status: RunStatusENUM.QUEUED,
    } as const;

    const runs = await this.flowRunsRead.find({
      // Two arms rather than one: TypeORM ORs an array of `where` objects, and
      // `retryAvailableAt` is nullable — a never-retried run has NULL there, and
      // NULL fails every comparison operator, so a lone `LessThanOrEqual(now)`
      // would silently return only the runs that had already failed once.
      where: [
        { ...assignment, retryAvailableAt: IsNull() },
        { ...assignment, retryAvailableAt: LessThanOrEqual(now) },
      ].flatMap(onlyClaimable),
      // enqueuedAt too: TypeORM cannot sort a joined search by a column it did not select.
      select: { flowRunId: true, enqueuedAt: true },
      // Oldest-first so a backlog past the cap drains fairly instead of starving
      // whatever has waited longest (same ordering as sweepPendingRuns).
      order: { enqueuedAt: 'ASC' },
      take: AGENT_ASSIGNED_RUNS_LIMIT,
    });

    return { items: runs.map((run) => buildRunAssignedPayload(run.flowRunId)) };
  }

  // ---------------------------------------------------------------------------
  // getSnapshot
  // ---------------------------------------------------------------------------

  async getSnapshot(flowRunId: string, agentCtx: AgentContext): Promise<RunSnapshotDto> {
    // From the primary: the replica may still show the attempt before this one, and the
    // agent reports the end of the run under the number that it gets here.
    const flowRun = await this.flowRuns.findOne({
      where: {
        flowRunId,
        executionTargetAgentId: agentCtx.agentId,
        organizationId: agentCtx.organizationId,
      },
      // SVC-BUG-003: flowVersionId is a normal column but flowSnapshot is
      // `select:false` (H5 perf) — explicitly select both so the run's
      // PINNED graph can be resolved below instead of the flow's live
      // published/draft version (a publish/edit mid-run must not swap the
      // graph out from under an in-flight agent run).
      select: {
        flowRunId: true,
        flowId: true,
        organizationId: true,
        inputs: true,
        enqueueNonce: true,
        offloadedInputsKey: true,
        timeoutSeconds: true,
        attempt: true,
        maxRetries: true,
        actorUserId: true,
        flowVersionId: true,
        flowSnapshot: true,
        targetVertexId: true,
        parentFlowRunId: true,
        // select:false too, so it must be named.
        seedOutputs: true,
      },
    });
    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    const itsFlow = { where: { flowId: flowRun.flowId, organizationId: agentCtx.organizationId } };
    // A flow can be new too, and the agent takes a 404 as final.
    const flow = (await this.flowsRead.findOne(itsFlow)) ?? (await this.ds.manager.findOne(Flow, itsFlow));
    if (!flow) {
      throw new NotFoundException(`Flow ${flowRun.flowId} not found`);
    }

    // SVC-BUG-003: resolve the graph the run was actually created against —
    // see resolvePinnedGraphData for the priority order.
    const pinnedGraph = await this.resolvePinnedGraphData(flowRun, flow);
    // A partial run stores the WHOLE graph and leaves the slicing to whoever
    // executes it. The agent executes every vertex it is given, so slice here:
    // that also protects agents already deployed. (svc-003-02, runner-003-01)
    const itsSteps = flowRun.targetVertexId ? this.sliceForPartialRun(pinnedGraph, flowRun.targetVertexId) : pinnedGraph;
    // With the steps in the versions of today, as a worker gets it: an agent does not move them itself.
    // A step that cannot be moved stays as it was, and the agent ends the run with the reason.
    const graphData = itsSteps ? liveGraph(itsSteps as FlowGraph).graph : itsSteps;

    // Always empty. The agent asks for the values in a signed request of its own,
    // AgentSecretsService.deliver, and agents from before that expect the field.
    const resolvedSecrets: Record<string, string> = {};

    const flowRunDto: RunSnapshotFlowRunDto & SnapshotReuseFields = new RunSnapshotFlowRunDto();
    flowRunDto.flowRunId = flowRun.flowRunId;
    flowRunDto.flowId = flowRun.flowId;
    flowRunDto.organizationId = flowRun.organizationId;
    flowRunDto.inputs = await this.payloadOffload.inputsOf(flowRun);
    flowRunDto.timeoutSeconds = flowRun.timeoutSeconds ?? 0;
    flowRunDto.attempt = flowRun.attempt;
    flowRunDto.maxRetries = Math.min(flowRun.maxRetries, MAX_RUN_ATTEMPTS);
    if (flowRun.seedOutputs) {
      flowRunDto.seedOutputs = flowRun.seedOutputs;
      if (flowRun.parentFlowRunId) flowRunDto.parentFlowRunId = flowRun.parentFlowRunId;
    }

    const flowDto = new RunSnapshotFlowDto();
    flowDto.flowId = flow.flowId;
    flowDto.name = flow.name;
    flowDto.data = graphData;

    const actorCtx = new RunSnapshotActorContextDto();
    actorCtx.userId = flowRun.actorUserId ?? null;
    actorCtx.organizationId = flowRun.organizationId;

    const snapshot = new RunSnapshotDto();
    snapshot.flowRun = flowRunDto;
    snapshot.flow = flowDto;
    snapshot.actorContext = actorCtx;
    snapshot.resolvedSecrets = resolvedSecrets;

    // FU#13: resolve the platform-wide schema-validate deadline FRESH on every
    // snapshot fetch (not at enqueue time), so an operator's change takes
    // effect for any dispatched run the agent has not fetched yet.
    // `PlatformSettingsService.getInt` already reads the replica; one extra
    // read per agent-run dispatch is negligible, so there is no cache.
    //
    // A settings blip must NEVER fail snapshot assembly — warn and omit
    // `limits`, and the agent falls through to its own env → compiled default.
    try {
      const rawTimeoutMs = await this.platformSettings.getInt(SCHEMA_VALIDATE_TIMEOUT_MS_SETTING_KEY, SCHEMA_VALIDATE_TIMEOUT_MS_DEFAULT);
      const limits = new RunSnapshotLimitsDto();
      // Clamp at READ time; the stored row is deliberately never rewritten.
      limits.schemaValidateTimeoutMs = clampSchemaValidateTimeoutMs(rawTimeoutMs);
      snapshot.limits = limits;
    } catch (err) {
      // NestJS Logger's second arg is the context string, not structured
      // metadata, so the detail goes in the message.
      this.logger.warn(`schema-validate deadline lookup failed for run ${flowRunId}; omitting snapshot.limits: ${(err as Error).message}`);
    }

    return snapshot;
  }

  /**
   * The graph that this run of this agent executes, read from the primary, or null
   * when there is no such run. Does not mind a missing target: getSnapshot reports it.
   */
  async executedGraph(flowRunId: string, agentCtx: AgentContext): Promise<FlowGraph | null> {
    const flowRun = await this.flowRuns.findOne({
      where: { flowRunId, executionTargetAgentId: agentCtx.agentId, organizationId: agentCtx.organizationId },
      select: { flowRunId: true, flowId: true, organizationId: true, flowVersionId: true, flowSnapshot: true, targetVertexId: true },
    });
    const graph = flowRun ? ((await this.resolvePinnedGraphData(flowRun)) as FlowGraph | null) : null;
    return graph && flowRun?.targetVertexId ? sliceToUpstreamCone(graph, flowRun.targetVertexId) : graph;
  }

  /** The target and its ancestors. Throws when the target is not in the graph: an empty slice would "succeed". */
  private sliceForPartialRun(graph: unknown, targetVertexId: string): FlowGraph {
    const sliced = sliceToUpstreamCone((graph ?? {}) as FlowGraph, targetVertexId);
    if (!sliced.nodes.some((n) => n.id === targetVertexId)) {
      throw new UnprocessableEntityException(`Target vertex ${targetVertexId} is not in the run's flow graph`);
    }
    return sliced;
  }

  // ---------------------------------------------------------------------------
  // claimStart
  // ---------------------------------------------------------------------------

  async claimStart(flowRunId: string, agentCtx: AgentContext, claim?: { runnerVersion?: string; runnerInstanceId?: string }, canFetchSecrets = false): Promise<void> {
    const result = await this.ds.manager
      .createQueryBuilder()
      .update(FlowRun)
      .set({
        status: RunStatusENUM.RUNNING,
        startedAt: () => 'now()',
        workerId: `agent:${agentCtx.agentId}`,
        heartbeatAt: () => 'now()',
        runnerVersion: claim?.runnerVersion ?? null,
        runnerInstanceId: claim?.runnerInstanceId ?? null,
      })
      .where('"flowRunId" = :flowRunId AND status = :queued AND "executionTargetAgentId" = :agentId AND "organizationId" = :orgId', {
        flowRunId,
        queued: RunStatusENUM.QUEUED,
        agentId: agentCtx.agentId,
        orgId: agentCtx.organizationId,
      })
      // As onlyClaimable, but on the primary and in the same statement as the claim.
      .andWhere('EXISTS (SELECT 1 FROM "organizations" org WHERE org."organizationId" = :orgId AND org."deletedDate" IS NULL AND (org."isActive" OR "flow_runs".attempt > 1))')
      .andWhere(FLOW_NOT_DELETED)
      .execute();

    if (result.affected === 0) {
      if (await this.ds.manager.existsBy(Organization, { organizationId: agentCtx.organizationId, isActive: false })) throw new ConflictException(ORG_SUSPENDED);
      throw new ConflictException(`FlowRun ${flowRunId} could not be claimed — not QUEUED or already taken`);
    }
    await this.refuseWithoutSecrets(flowRunId, agentCtx, canFetchSecrets);
  }

  /**
   * Ends a run whose secrets this agent cannot get. It was refused at its start
   * already if that was known then; the agent may have been replaced by an older
   * version since. 410, because every version takes that as "nothing to do". An
   * older one would send the id of the secret in place of its value. (D16)
   */
  private async refuseWithoutSecrets(flowRunId: string, agentCtx: AgentContext, canFetchSecrets: boolean): Promise<void> {
    const graph = await this.executedGraph(flowRunId, agentCtx);
    if (!graph || secretsOfRun(graph).length === 0) return;
    const { agentId, organizationId } = agentCtx;
    let problem = await agentSecretsProblem(this.ds.manager, organizationId, agentId, graph);
    if (!problem && !canFetchSecrets) problem = notEnrolled((await this.ds.manager.findOne(Agent, { where: { agentId, organizationId }, select: { agentId: true, name: true } }))?.name);
    if (!problem) return;
    this.logger.warn(`run ${flowRunId} ended at its claim: agent=${agentId} code=${problem.code}`);
    await this.failClaimedRun(flowRunId, agentCtx, { type: 'secret_unavailable', message: problem.message });
    throw new GoneException({ code: problem.code, message: problem.code });
  }

  /** FAILED, without another attempt, if this agent still has the run. A report of the agent that comes later changes nothing. */
  async failClaimedRun(flowRunId: string, agentCtx: AgentContext, error: { type: string; message: string }, attempt?: number): Promise<void> {
    await this.endClaimedRun(flowRunId, agentCtx, { status: RunStatusENUM.FAILED, error }, attempt);
  }

  /** For a run that was stopped before its first step. */
  async cancelClaimedRun(flowRunId: string, agentCtx: AgentContext, attempt: number): Promise<void> {
    await this.endClaimedRun(flowRunId, agentCtx, { status: RunStatusENUM.CANCELLED }, attempt);
  }

  private async endClaimedRun(flowRunId: string, agentCtx: AgentContext, end: { status: RunStatusENUM.FAILED; error: { type: string; message: string } } | { status: RunStatusENUM.CANCELLED }, attempt?: number): Promise<void> {
    const mine = {
      flowRunId,
      organizationId: agentCtx.organizationId,
      executionTargetAgentId: agentCtx.agentId,
      workerId: `agent:${agentCtx.agentId}`,
      status: RunStatusENUM.RUNNING,
      ...(attempt === undefined ? {} : { attempt }),
    };
    const { affected } = await this.flowRuns.update(mine, { ...end, finishedAt: new Date() });
    if (!affected) return;
    // Its slot is on the server that has the stream of the agent.
    await announceAgentChange(this.ds, { kind: 'run_ended', agentId: agentCtx.agentId, flowRunId });
    const run = await this.flowRuns.findOne({
      where: { flowRunId, organizationId: agentCtx.organizationId },
      select: { flowRunId: true, organizationId: true, flowId: true, actorUserId: true, flow: { flowId: true, name: true } },
      relations: { flow: true },
    });
    if (!run) return;
    const by = end.status === RunStatusENUM.CANCELLED ? await whoCancelledRun(this.sharedRedis, flowRunId) : { actorUserId: run.actorUserId ?? null };
    inPlaceOf(by, () =>
      this.events.emit(mapStatusToEventName(end.status), {
        ...runEnded(run, 'error' in end ? end.error : null),
        status: end.status,
        actorUserId: by.actorUserId,
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // heartbeat
  // ---------------------------------------------------------------------------

  async heartbeat(flowRunId: string, agentCtx: AgentContext): Promise<{ cancelRequested: boolean }> {
    // F4 (SVC-BUG-001 CAS discipline): bump heartbeatAt with a compare-and-swap
    // on the WRITER guarded by `status = RUNNING`, and derive the liveness
    // decision from the write's affected-count — NOT from a prior read-replica
    // status gate. The old code read status from the lagging replica, so it
    // could (a) 410 a genuinely-RUNNING run whose claim the replica had not yet
    // caught up to, and (b) bump heartbeatAt on a run already terminal on the
    // primary. Ownership scope (org + this agent) stays in the WHERE — never
    // trusted from the request body. Same CAS discipline as claimStart, on the
    // writer repo.
    const result = await this.flowRuns
      .createQueryBuilder()
      .update(FlowRun)
      .set({ heartbeatAt: () => 'now()' })
      .where('"flowRunId" = :flowRunId AND "organizationId" = :orgId AND "executionTargetAgentId" = :agentId AND status = :running', {
        flowRunId,
        orgId: agentCtx.organizationId,
        agentId: agentCtx.agentId,
        running: RunStatusENUM.RUNNING,
      })
      .execute();

    if (result.affected && result.affected > 0) {
      return { cancelRequested: await this.wasCancelRequested(flowRunId) };
    }

    // The CAS matched nothing: the run is not this agent's RUNNING run. Read on
    // the WRITER (never the lagging replica, so a run that just went terminal on
    // the primary cannot be misclassified) only to pick the right error —
    // "not found / not this agent's" (404) vs "found but no longer RUNNING" (410).
    const flowRun = await this.flowRuns.findOne({
      where: {
        flowRunId,
        executionTargetAgentId: agentCtx.agentId,
        organizationId: agentCtx.organizationId,
      },
      select: {
        flowRunId: true,
        status: true,
      },
    });
    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }
    throw new GoneException(`FlowRun ${flowRunId} is no longer RUNNING (status: ${flowRun.status})`);
  }

  /** Unreadable counts as "no": the next heartbeat asks again, and a beat or a terminal must not fail over it. */
  private async wasCancelRequested(flowRunId: string): Promise<boolean> {
    try {
      return await isRunCancelRequested(this.sharedRedis, flowRunId);
    } catch (err) {
      this.logger.warn(`cancel request of run ${flowRunId} could not be read: ${(err as Error).message}`);
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // applyTerminal
  // ---------------------------------------------------------------------------

  async applyTerminal(flowRunId: string, agentCtx: AgentContext, dto: RunTerminalDto): Promise<void> {
    // From the primary, as in getSnapshot: the agent does not report again after a 404, and the state of a
    // moment ago would decide about another attempt (svc-003-06).
    const flowRun = await this.flowRuns.findOne({
      where: {
        flowRunId,
        executionTargetAgentId: agentCtx.agentId,
        organizationId: agentCtx.organizationId,
      },
      relations: { flow: true },
    });

    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    // Idempotent no-op: if already terminal, do nothing
    if (TERMINAL_STATUSES.has(flowRun.status)) {
      return;
    }

    if (dto.status === RunStatusENUM.CANCELLED) {
      let requested: boolean;
      try {
        requested = await isRunCancelRequested(this.sharedRedis, flowRunId);
      } catch (err) {
        // The agent retries a 5xx, so the outcome is not lost.
        this.logger.warn(`cancel request of run ${flowRunId} could not be read: ${(err as Error).message}`);
        throw new ServiceUnavailableException('The cancel request could not be checked. Try again.');
      }
      // Not a 403: the runner takes that as a dead session, drains and exits.
      if (!requested) throw new ConflictException(`Nobody asked to cancel run ${flowRunId}`);
    } else if (!AGENT_REPORTABLE_TERMINAL_STATUSES.has(dto.status)) {
      throw new ForbiddenException(`Agents may not report status '${dto.status}'.`);
    }

    // A run the user asked to stop is not started again. (svc-003-04)
    //
    // A repeat starts from the first step, so it would also repeat every write. Only
    // the agent knows whether there was one, and whether the failure can pass at all.
    // An agent that does not say so is too old to know: its run is not repeated.
    // (svc-003-05)
    const mayRepeat = (dto.status === RunStatusENUM.FAILED || dto.status === RunStatusENUM.TIMED_OUT) && dto.retryable === true && flowRun.autoRetry;
    //
    // The attempt that is reporting. svc's own read is only a guess at it.
    const attempt = dto.attempt ?? flowRun.attempt;
    const expectedWorkerId = `agent:${agentCtx.agentId}`;
    const shouldRetry = mayRepeat && attempt < Math.min(flowRun.maxRetries, MAX_RUN_ATTEMPTS) && !(await this.wasCancelRequested(flowRunId));

    if (shouldRetry) {
      // Exponential backoff with jitter: min(baseDelaySec * 2^(attempt-1), ceiling) * (1 ± jitter)
      const baseDelay = RETRY_BASE_DELAY_S * Math.pow(2, attempt - 1);
      const cappedDelay = Math.min(baseDelay, RETRY_CEILING_S);
      const jitter = cappedDelay * RETRY_JITTER_RATIO * (Math.random() * 2 - 1);
      const delaySeconds = Math.max(0, Math.round(cappedDelay + jitter));

      const retryAvailableAt = new Date(Date.now() + delaySeconds * 1000);

      // F1 (extends SVC-BUG-001): the retry branch re-queues the run to a
      // NON-terminal status (QUEUED), so the prior `status NOT IN (terminal)`
      // guard was too loose — it also matched the QUEUED row a first POST had
      // just written AND a re-dispatched RUNNING row on a fresh attempt. A
      // concurrent or client-retried duplicate terminal POST could therefore
      // re-queue the run a second time (a duplicate run.retrying → double
      // concurrency-slot release) and strand an in-flight later attempt (double
      // side effects). Guard on the EXACT prior state this POST observed
      // instead: `status = RUNNING` (mirroring claimStart's `status = QUEUED`
      // CAS) AND the identity of the attempt that is reporting — its attempt
      // number and this agent's workerId. Only the attempt that observed this
      // RUNNING row can re-queue itself; any other observer (the QUEUED
      // post-first-requeue row, or a newer RUNNING attempt whose number differs)
      // affects 0 rows and returns success WITHOUT re-emitting run.retrying or
      // re-releasing the slot.
      const retryResult = await this.ds.manager
        .createQueryBuilder()
        .update(FlowRun)
        .set({
          status: RunStatusENUM.QUEUED,
          attempt: attempt + 1,
          retryAvailableAt,
          workerId: null,
          startedAt: null,
          heartbeatAt: null,
        })
        .where('"flowRunId" = :flowRunId AND "organizationId" = :orgId AND status = :running AND attempt = :expectedAttempt AND "workerId" = :expectedWorkerId', {
          flowRunId,
          orgId: agentCtx.organizationId,
          running: RunStatusENUM.RUNNING,
          expectedAttempt: attempt,
          expectedWorkerId,
        })
        .execute();

      if (retryResult.affected === 0) {
        // Idempotent no-op: the row this POST observed is no longer the RUNNING
        // attempt it terminated — it was already re-queued (and possibly
        // re-dispatched onto a newer attempt), or reached a terminal status
        // (e.g. a server-initiated cancel) between our replica read and this
        // UPDATE. Do not re-emit run.retrying or re-release the slot for a
        // transition that didn't happen.
        return;
      }

      // The run leaves the agent (back to QUEUED) but does NOT reach terminal,
      // so no run.completed/failed fires. Emit run.retrying so the dispatcher
      // releases the agent's concurrency slot — the sweep will re-dispatch this
      // QUEUED run later and re-claim a slot. Without this the slot stayed
      // incremented across every retry and the agent leaked capacity.
      this.events.emit('run.retrying', {
        flowRunId,
        organizationId: flowRun.organizationId,
      });
      await announceAgentChange(this.ds, { kind: 'run_ended', agentId: agentCtx.agentId, flowRunId });
      return;
    }

    // Write terminal status. Normalize result/error before persisting to enforce
    // depth/key-count/size bounds (svc-01-F7: an agent can POST arbitrary payloads).
    // agentruntime-1-1: apply the cap to ANY object-typed value, arrays INCLUDED.
    // @IsObject() + ValidationPipe reject arrays at the DTO layer today, but this
    // normalizeMeta pass is the defense-in-depth for a bypassed/weakened DTO layer
    // — an array (or a deeply-nested array) must not fall through to a raw,
    // UNBOUNDED persist. normalizeMeta bounds arrays too: Object.keys(arr).length
    // is the element count (key cap), objectDepth recurses arrays (depth cap), and
    // JSON.stringify covers the byte cap.
    //
    // Cleaned last, once the size is known to be small: the agent takes a 400 as
    // final, so a NUL in the result would leave the run RUNNING (svc-914-05).
    const rawResult = typeof dto.result === 'object' && dto.result !== null ? (dto.result as Record<string, unknown>) : null;
    const normalizedResult = withStorableText(rawResult ? withValidMasks(normalizeMeta(rawResult, MAX_RESULT_DEPTH, MAX_RESULT_KEYS, MAX_RESULT_BYTES)) : ((dto.result as object) ?? null));
    const rawError = typeof dto.error === 'object' && dto.error !== null ? (dto.error as unknown as Record<string, unknown>) : null;
    const normalizedError = withStorableText(rawError ? normalizeMeta(rawError, MAX_RESULT_DEPTH, MAX_RESULT_KEYS, MAX_RESULT_BYTES) : (dto.error ?? null));

    // SVC-BUG-001: the idempotency check above (line ~267) reads from the READ
    // REPLICA, which can lag the primary. An unconditional UPDATE here would
    // let a stale-read agent overwrite a server-initiated CANCELLED (or race a
    // concurrent duplicate terminal POST) with SUCCEEDED/FAILED/TIMED_OUT,
    // firing the wrong terminal event. Guard the WHERE with a non-terminal
    // status compare-and-swap — same pattern as claimStart's conditional
    // `status = QUEUED` UPDATE — so the transition is atomic against the
    // PRIMARY's current status, not just the replica snapshot we read above.
    //
    // RUNNING on this agent, not merely "not terminal": a report that the agent sends
    // again finds the run QUEUED for the next attempt, and must not end it. When the next
    // attempt runs already, only the attempt number tells them apart. An old agent does
    // not send it, and our own read may lag, so then it is not compared.
    const terminalResult = await this.ds.manager
      .createQueryBuilder()
      .update(FlowRun)
      .set({
        status: dto.status,
        finishedAt: new Date(),
        result: normalizedResult,
        error: normalizedError,
      })
      .where(`"flowRunId" = :flowRunId AND "organizationId" = :orgId AND status = :running AND "workerId" = :expectedWorkerId${dto.attempt === undefined ? '' : ' AND attempt = :expectedAttempt'}`, {
        flowRunId,
        orgId: agentCtx.organizationId,
        running: RunStatusENUM.RUNNING,
        expectedWorkerId,
        expectedAttempt: dto.attempt,
      })
      .execute();

    if (terminalResult.affected === 0) {
      // Idempotent no-op: the run already reached a terminal status (e.g. a
      // server-initiated CANCELLED, or a concurrent duplicate terminal POST)
      // between our replica read and this UPDATE. Do not emit a terminal
      // event for a transition that didn't happen — the run's real terminal
      // state was already written and its own event already fired.
      return;
    }

    // Emit the event that MATCHES the outcome. Previously this hardcoded
    // run.completed for every agent terminal, so a FAILED/TIMED_OUT agent run
    // fired run.completed — misleading every consumer that branches on success
    // vs failure (notifications, retry policy, audit). dto.status is one of the
    // terminal RunStatusENUM values (SUCCEEDED/FAILED/TIMED_OUT), which map 1:1
    // onto TerminalStatusString.
    const by = dto.status === RunStatusENUM.CANCELLED ? await whoCancelledRun(this.sharedRedis, flowRunId) : { actorUserId: flowRun.actorUserId ?? null };
    inPlaceOf(by, () =>
      this.events.emit(mapStatusToEventName(dto.status), {
        ...runEnded(flowRun, dto.error),
        status: dto.status,
        actorUserId: by.actorUserId,
      }),
    );
    await announceAgentChange(this.ds, { kind: 'run_ended', agentId: agentCtx.agentId, flowRunId });
  }

  // ---------------------------------------------------------------------------
  // budgetCheck
  // ---------------------------------------------------------------------------

  /**
   * FLUX-UX-1 C2: sourced from the CREDIT verdict, not the retiring cents one.
   * `canProceed` keeps its meaning and is the only field the agent reads
   * (`runner/src/agent/cloud-client.ts` narrows to `{ canProceed }`).
   */
  async budgetCheck(flowRunId: string, agent: AgentContext): Promise<CreditVerdictDTO> {
    const orgId = await this.resolveRunOrg(flowRunId, agent);
    // MID-WORK → 'allow' (SVC-SEC-054 ruling #18) — the on-prem twin of
    // `InternalBudgetController.budgetCheck`. The agent polls this from inside a
    // dispatched run it is already executing on the customer's own hardware. A
    // deny here would kill live work without recovering a cent, and on-prem it
    // would do so for a run whose compute we are not even paying for.
    return (await this.gate.creditVerdict(orgId, 'allow')) ?? AGENT_BUDGET_ALLOW;
  }

  // ---------------------------------------------------------------------------
  // batchCreateArtifacts — POST :flowRunId/artifacts
  // ---------------------------------------------------------------------------

  /**
   * Agent-authed equivalent of POST /internal/runs/:id/artifacts.
   *
   * Security: run-ownership is verified (executionTargetAgentId = agentId +
   * organizationId = agent.organizationId) before any write.
   * orgId is resolved from the FlowRun row — it is NEVER trusted from the body.
   *
   * Idempotent for the same reason as the internal route: RunArtifact rows have
   * no unique constraint on (flowRunId, vertexId) by design so the runner can
   * emit multiple artifacts per vertex. The service deduplication contract is
   * documented in RunArtifactService.createBatch.
   */
  async batchCreateArtifacts(flowRunId: string, agent: AgentContext, records: CreateRunArtifactDTO[]): Promise<RunArtifact[]> {
    if (records.length > MAX_ARTIFACTS_BATCH) {
      throw new ForbiddenException(`Batch size ${records.length} exceeds the maximum of ${MAX_ARTIFACTS_BATCH} artifacts per request`);
    }
    // Ownership check: resolves the real orgId from the DB; throws 404 if the
    // run doesn't exist or isn't assigned to this agent's org + agentId.
    const flowRun = await findWithReplicaFallback('agent_artifacts_run', this.flowRunsRead, this.flowRuns, (repo) =>
      repo.findOne({
        where: { flowRunId, executionTargetAgentId: agent.agentId, organizationId: agent.organizationId },
        select: { flowRunId: true, flowId: true, organizationId: true, flowVersionId: true, flowSnapshot: true },
      }),
    );
    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    // svc signs URLs for and deletes these objects with the named connector's
    // credentials, so an agent may name only a connector its run references —
    // the same gate resolveCredentials applies. (svc-006-03)
    const connectorIds = new Set<string>();
    for (const record of records) {
      for (const holder of [record.destination, record.destinationRef] as Array<{ connectorInstanceId?: unknown } | undefined>) {
        const id = holder?.connectorInstanceId;
        // A non-string id matches nothing in the graph, so it is refused below.
        if (id !== undefined && id !== null) connectorIds.add(typeof id === 'string' ? id : '(malformed)');
      }
    }
    if (connectorIds.size > 0) {
      await this.assertConnectorInstancesReferencedByRun(flowRun, connectorIds);
    }

    return this.artifactService.createBatch(flowRun.organizationId, flowRunId, records);
  }

  // ---------------------------------------------------------------------------
  // resolveCredentials — POST :flowRunId/resolve-credentials
  // ---------------------------------------------------------------------------

  /**
   * Resolve connector-instance credentials for an agent run.
   *
   * CRITICAL SECURITY CONTROLS:
   *  1. Run-ownership: the run is RUNNING on this agent of this organization, by one
   *     query on the primary that also fetches flowId.
   *  2. Run-reference scoping: the connectorInstanceId MUST be referenced by a
   *     CONNECTOR_INSTANCE input in the run's flow graph. A compromised agent that
   *     knows another org's connectorInstanceId cannot exfiltrate its credentials —
   *     it 403s rather than leaking.
   *  3. Org-scoping: ConnectorInstanceInternalService.resolveCredentialsEnvelopeForRun
   *     scopes the credential lookup by the run's org, so a cross-org id 404s.
   *
   * Audit: WARN-level log of the credential access (connectorInstanceId + runId +
   * agentId). WARN so the security trail survives aggregator INFO filters.
   * Credential VALUES are never logged.
   */
  async resolveCredentials(flowRunId: string, agent: AgentContext, connectorInstanceId: string): Promise<ResolvedConnectorCredentialsEnvelope> {
    // Single read: ownership check + flowId fetch in one query. Eliminates the
    // second FlowRun read that would otherwise happen inside
    // extractConnectorInstanceIdsForRun (MED-1 fix).
    // SVC-BUG-003: also select flowVersionId + flowSnapshot (select:false) so
    // the run-reference gate below scans the run's PINNED graph rather than
    // the flow's live published/draft version.
    const flowRun = await this.flowRuns.findOne({
      where: {
        flowRunId,
        executionTargetAgentId: agent.agentId,
        organizationId: agent.organizationId,
        // Only while this agent runs it: an agent keeps the ids of all runs it ever
        // had. From the primary, which knows the end of a run at once. (svc-001-05)
        status: RunStatusENUM.RUNNING,
        workerId: `agent:${agent.agentId}`,
      },
      select: { flowRunId: true, flowId: true, organizationId: true, flowVersionId: true, flowSnapshot: true },
    });
    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    // Run-reference gate: connectorInstanceId must appear in the run's pinned graph.
    await this.assertConnectorInstancesReferencedByRun(flowRun, [connectorInstanceId]);

    // WARN-level so the credential-access trail survives aggregator INFO filters.
    // Values are never logged — keys only.
    this.logger.warn('agent credential access', {
      agentId: agent.agentId,
      organizationId: agent.organizationId,
      flowRunId,
      connectorInstanceId,
    });

    return this.connectorCredentials.resolveCredentialsEnvelopeForRun(connectorInstanceId, flowRunId);
  }

  /**
   * Verify that every id in `connectorInstanceIds` appears in the run's PINNED
   * graph, and throw 403 if one does not.
   *
   * Accepts the already-fetched `flowRun` fields (flowId/organizationId/
   * flowVersionId/flowSnapshot) so the caller doesn't pay an extra FlowRun
   * read (the run row is loaded once in `resolveCredentials` and threaded
   * here).
   *
   * This is the key run-reference scoping control described in the Wave 4.1b
   * spec. SVC-BUG-003: scans the run's pinned graph (flowSnapshot /
   * flowVersionId), not the flow's live published/draft version — otherwise a
   * connector ref present in the run's actual graph but removed from the
   * current draft would false-403 mid-run, and a connector added to the live
   * version but absent from the run's actual graph would false-pass.
   */
  private async assertConnectorInstancesReferencedByRun(flowRun: Pick<FlowRun, 'flowId' | 'organizationId' | 'flowVersionId' | 'flowSnapshot'>, connectorInstanceIds: Iterable<string>): Promise<void> {
    const referenced = await this.extractConnectorInstanceIdsForRun(flowRun);
    for (const connectorInstanceId of connectorInstanceIds) {
      if (!referenced.has(connectorInstanceId)) {
        // Use 403 (not 404) to avoid confirming that the connector instance exists
        // at all; an attacker probing for valid IDs gets nothing useful.
        throw new ForbiddenException(`ConnectorInstance ${connectorInstanceId} is not referenced by the run's flow graph`);
      }
    }
  }

  /**
   * Scan all vertices in the run's PINNED graph (see resolvePinnedGraphData)
   * and return the set of UUID-shaped string values found in each vertex's
   * config (= `node.data` minus `componentId`).
   *
   * We scan conservatively: any UUID-shaped string value nested one level under
   * a node's `data` is treated as a potential connectorInstanceId. The type
   * discriminator (`InputTypeENUM.CONNECTOR_INSTANCE` on the manifest's input
   * definition) is NOT available here without loading every component manifest,
   * so we use the practical shortcut: scan all string values that look like UUIDs
   * in each node's config.
   *
   * IMPORTANT DISAMBIGUATION: this is deliberately permissive. Scanning ALL
   * UUID-shaped string values includes both CONNECTOR_INSTANCE inputs AND any
   * other UUID-typed inputs (e.g. a "flowId" reference). The result is a SUPERSET
   * of the actual connector-instance set. This is safe for our security gate:
   * a false-positive only means a non-connector UUID "unlocks" a resolution
   * attempt — which then fails at the ConnectorInstanceInternalService level
   * (the ID won't match any ConnectorInstance row in the org). The important
   * invariant is that false NEGATIVES are impossible: a real connector instance
   * reference will always appear as a UUID in the config.
   *
   * If a stricter approach is needed later (e.g., manifest-type-based scanning),
   * that can be added without a breaking API change.
   */
  private async extractConnectorInstanceIdsForRun(flowRun: Pick<FlowRun, 'flowId' | 'organizationId' | 'flowVersionId' | 'flowSnapshot'>): Promise<Set<string>> {
    const graphData = (await this.resolvePinnedGraphData(flowRun)) as { nodes?: Array<{ data?: Record<string, unknown> }> } | null;
    if (!graphData?.nodes) {
      // No graph at all → empty set → any resolve-credentials call will 403
      return new Set();
    }

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const ids = new Set<string>();

    // svc-01-F2: recurse into nested objects/arrays so a component that stores
    // its connector reference under data.config.connectorInstanceId (or any
    // depth) is still detected. False positives (non-connector UUIDs) are
    // acceptable — the gate is an allow-list and the check in resolveCredentials
    // verifies org ownership of each id before use.
    //
    // agentruntime-1-3: the gate's documented invariant (above) is that a real
    // connector reference can NEVER be missed. A tight depth cap (was 8) breaks
    // that invariant — a connectorInstanceId nested 9+ levels under data would be
    // dropped and resolveCredentials would false-403 a legitimately-referenced
    // instance mid-run (an availability failure). The run-pinned graph is
    // org-authored (not agent-controlled), so raise the cap WELL beyond any
    // realistic authored-graph depth while keeping termination bounded against a
    // pathological/cyclic payload via BOTH a visited-set (cycles) and a
    // total-node budget (fan-out).
    const MAX_SCAN_DEPTH = 64;
    const MAX_SCAN_NODES = 100_000;
    const seen = new WeakSet<object>();
    let scanned = 0;
    function collectUuids(value: unknown, depth: number): void {
      if (depth > MAX_SCAN_DEPTH) return;
      if (scanned++ > MAX_SCAN_NODES) return; // total-work budget guarantees termination
      if (typeof value === 'string' && uuidPattern.test(value)) {
        ids.add(value);
      } else if (Array.isArray(value)) {
        if (seen.has(value)) return; // cycle guard
        seen.add(value);
        for (const item of value) collectUuids(item, depth + 1);
      } else if (value !== null && typeof value === 'object') {
        if (seen.has(value)) return; // cycle guard
        seen.add(value);
        for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
          // Skip componentId — that is the component type identifier, not a
          // connector instance reference.
          if (key === 'componentId') continue;
          collectUuids(child, depth + 1);
        }
      }
    }

    for (const node of graphData.nodes) {
      const data = node?.data;
      if (!data || typeof data !== 'object') continue;
      for (const [key, value] of Object.entries(data)) {
        if (key === 'componentId') continue;
        collectUuids(value, 0);
      }
    }

    return ids;
  }

  // ---------------------------------------------------------------------------
  // batchLog — POST :flowRunId/log
  // ---------------------------------------------------------------------------

  /**
   * Accept a batch of component log events from the on-prem agent and publish
   * them to the run-events Redis stream so the SSE pipeline delivers them to the
   * browser in real time.
   *
   * Security:
   *  - Run-ownership verified via resolveRunOrg.
   *  - Message and meta sizes are capped before XADD.
   *  - Fire-and-forget XADD (best-effort observability); stream errors are logged
   *    but not propagated to the caller.
   *
   * The event shape matches the existing `log` RunEvent type so the SSE pipeline
   * and the browser's run-viewer treat agent logs identically to worker logs.
   */
  async batchLog(flowRunId: string, agent: AgentContext, entries: AgentLogEntry[]): Promise<void> {
    if (entries.length > MAX_LOG_BATCH) {
      throw new ForbiddenException(`Batch size ${entries.length} exceeds the maximum of ${MAX_LOG_BATCH} log entries per request`);
    }
    // Ownership check — throws 404 if not found / not this agent's run
    await this.resolveRunOrg(flowRunId, agent);

    const now = Date.now();
    for (const entry of entries) {
      // Cap message + meta to prevent stream bloat.
      const message = cleanAndCut(entry.message, MAX_LOG_MESSAGE_BYTES, '[truncated]', (s) => Buffer.byteLength(s));
      // normalizeMeta enforces depth/key-count bounds before the byte-size cap
      const meta = entry.meta ? (hideSecretsInValue(normalizeMeta(entry.meta, MAX_META_DEPTH, MAX_META_KEYS, MAX_LOG_META_BYTES)) as Record<string, unknown>) : undefined;

      const event: RunEvent = {
        type: 'log',
        category: 'content',
        runId: flowRunId,
        vertexId: entry.vertexId,
        level: entry.level,
        message,
        ...(meta ? { meta } : {}),
        ts: now,
      };

      const payload = JSON.stringify(event);
      void this.streamRedis.xadd(RUN_EVENTS_STREAM_KEY, 'MAXLEN', '~', String(RUN_EVENTS_STREAM_MAXLEN), '*', 'event', payload).catch((err: Error) => {
        this.logger.warn('agent log XADD failed', { flowRunId, error: err.message });
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export interface AgentLogEntry {
  vertexId: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  meta?: Record<string, unknown>;
}

/**
 * Normalise a log `meta` object with layered guards (LOW-2 DoS defence):
 *  1. Depth cap: reject objects deeper than `maxDepth` levels.
 *  2. Key-count cap: reject objects with more than `maxKeys` top-level keys.
 *  3. Byte-size cap: reject objects whose JSON serialisation exceeds `maxBytes`.
 *
 * All three violations replace the meta with a sentinel `{ _truncated: true, ... }`
 * so the drop is always visible in the stream (no silent data loss).
 *
 * Depth is measured via a bounded recursive walk — early-exits on the first
 * violation so it can't be used to scan unbounded input.
 */
function normalizeMeta(meta: Record<string, unknown>, maxDepth: number, maxKeys: number, maxBytes: number): Record<string, unknown> {
  const topKeys = Object.keys(meta).length;
  if (topKeys > maxKeys) {
    return { _truncated: true, _reason: 'too_many_keys', _keyCount: topKeys };
  }

  const depth = objectDepth(meta, maxDepth + 1);
  if (depth > maxDepth) {
    return { _truncated: true, _reason: 'too_deep', _depth: depth };
  }

  // agentruntime-1-2: measure the serialized size in REAL UTF-8 bytes, not
  // UTF-16 code units. `String.prototype.length` counts code units, so a
  // multibyte payload (CJK/emoji) exceeds a byte-named cap by ~2-3× before this
  // check trips. TextEncoder().encode(...).length gives the true byte count.
  const raw = JSON.stringify(meta);
  const rawBytes = new TextEncoder().encode(raw).length;
  if (rawBytes > maxBytes) {
    return { _truncated: true, _reason: 'too_large', _originalBytes: rawBytes };
  }

  return meta;
}

/**
 * Compute the nesting depth of a plain object up to a `limit`.
 * Stops recursion as soon as the limit is exceeded — avoids unbounded
 * traversal of a maliciously crafted object graph.
 */
function objectDepth(value: unknown, limit: number): number {
  if (limit <= 0) return limit; // early-exit sentinel
  if (value === null || typeof value !== 'object') return 0;
  // SVC-BUG-008: treat an array as a nesting level and recurse into its elements.
  // Previously arrays returned 0 and were never traversed, so an object graph nested
  // inside arrays (e.g. {a:[{b:[{c:…}]}]}) measured as shallow depth and bypassed the
  // too_deep DoS guard. Iterating array items with depth+1 closes that bypass.
  const children = Array.isArray(value) ? value : Object.values(value as Record<string, unknown>);
  let max = 0;
  for (const v of children) {
    const d = objectDepth(v, limit - 1);
    if (d + 1 > max) max = d + 1;
    if (max >= limit) return max; // hit the cap — stop scanning
  }
  return max;
}
