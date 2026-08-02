// svc/src/agents/services/agentRuntime.service.ts
import { ForbiddenException, Inject, Injectable, Logger, NotFoundException, ConflictException, GoneException } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import type { Redis } from 'ioredis';
import type { RunEvent } from '@kineticflux/shared-dto';
import type { CreditVerdictDTO } from '@kineticflux/shared-dto/token-svc/creditCheck.dto';
import { BillingModeENUM } from '@kineticflux/shared-dto/enums/billingMode.enum';
import {
  FlowRun,
  Flow,
  FlowVersion,
  RunStatusENUM,
  RunSnapshotDto,
  RunSnapshotFlowRunDto,
  RunSnapshotFlowDto,
  RunSnapshotActorContextDto,
  RunSnapshotLimitsDto,
  RunTerminalDto,
  SCHEMA_VALIDATE_TIMEOUT_MS_SETTING_KEY,
  SCHEMA_VALIDATE_TIMEOUT_MS_DEFAULT,
  clampSchemaValidateTimeoutMs,
} from '@kineticflux/shared-dto';
import type { CreateRunArtifactDTO } from '@kineticflux/shared-dto/run-artifact/dto/create-run-artifact.dto';
import type { RunArtifact } from '@kineticflux/shared-dto/run-artifact/run-artifact.entity';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import type { AgentContext } from './agentAuth.service.js';
import { mapStatusToEventName } from '../../runs/runStatusEvent.util.js';
import { RunArtifactService } from '../../artifacts/services/run-artifact.service.js';
import { ConnectorInstanceInternalService } from '../../connectors/internal/connectorInstanceInternal.service.js';
import type { ResolvedConnectorCredentialsEnvelope } from '../../connectors/internal/credentials/envelope.js';
import { RUN_EVENTS_STREAM_KEY } from '../../runEvents/runEvents.constants.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';

export const AGENT_STREAM_REDIS_CLIENT = 'AGENT_STREAM_REDIS_CLIENT';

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
const STREAM_MAXLEN = 100_000;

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
// (below) is the orthogonal gate that prevents agents from actively self-reporting
// CANCELLED; TERMINAL_STATUSES is the idempotent early-return guard.
const TERMINAL_STATUSES: ReadonlySet<string> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);

/**
 * Statuses an agent may self-report via the terminal endpoint.
 *
 * CANCELLED is explicitly excluded: cancellation is server-initiated (via the
 * admin or user surface) and is written by svc, not by the agent. An agent
 * reporting CANCELLED would mask the real outcome; the run state machine should
 * only move to CANCELLED through the authoritative cancel endpoint.
 *
 * Follow-up: tighten shared-dto RunTerminalDto.status @IsIn to exclude
 * CANCELLED at the DTO level in a coordinated release (the DTO is shared with
 * the worker runner, which also cannot self-report CANCELLED).
 */
const AGENT_REPORTABLE_TERMINAL_STATUSES: ReadonlySet<string> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT]);

// Number(env)-fail-open sweep: `parseInt(env ?? default, 10)` fails OPEN — a
// typo yields NaN, which would silently corrupt the retry backoff schedule.
// Refuse to boot on a bad operator-set value instead.
const RETRY_BASE_DELAY_S = requirePosIntEnv('WORKER_AGENT_RETRY_BASE_DELAY_S', process.env.WORKER_AGENT_RETRY_BASE_DELAY_S, 30);
const RETRY_CEILING_S = requirePosIntEnv('WORKER_AGENT_RETRY_CEILING_S', process.env.WORKER_AGENT_RETRY_CEILING_S, 1800);
// WORKER_RETRY_JITTER_RATIO is a 0..1 ratio, not a positive integer —
// requirePosIntEnv's contract doesn't fit. Left on parseFloat (out of scope for
// this sweep; flagged in the W2.1 report as a follow-up needing a dedicated
// float validator rather than a bespoke one-off here).
const RETRY_JITTER_RATIO = parseFloat(process.env.WORKER_RETRY_JITTER_RATIO ?? '0.25');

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
  ) {}

  // ---------------------------------------------------------------------------
  // resolveRunOrg — security-critical: validates run belongs to agent's org
  // ---------------------------------------------------------------------------

  private async resolveRunOrg(flowRunId: string, agentCtx: AgentContext): Promise<string> {
    const flowRun = await this.flowRunsRead.findOne({
      where: {
        flowRunId,
        executionTargetAgentId: agentCtx.agentId,
        organizationId: agentCtx.organizationId,
      },
      select: { flowRunId: true, organizationId: true },
    });
    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }
    return flowRun.organizationId;
  }

  // ---------------------------------------------------------------------------
  // getSnapshot
  // ---------------------------------------------------------------------------

  async getSnapshot(flowRunId: string, agentCtx: AgentContext): Promise<RunSnapshotDto> {
    const flowRun = await this.flowRunsRead.findOne({
      where: {
        flowRunId,
        executionTargetAgentId: agentCtx.agentId,
        organizationId: agentCtx.organizationId,
      },
    });
    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    const flow = await this.flowsRead.findOne({
      where: { flowId: flowRun.flowId, organizationId: agentCtx.organizationId },
    });
    if (!flow) {
      throw new NotFoundException(`Flow ${flowRun.flowId} not found`);
    }

    // Load the published (or draft) version's graph data.
    // Using DataSource.manager to bypass the per-org TypeORM guard on FlowVersion
    // (FlowVersion is accessed by FK, not by user-supplied org filter, but we
    // already verified the parent Flow is org-scoped above).
    const versionId = flow.publishedVersionId ?? flow.draftVersionId;
    let graphData: unknown = null;
    if (versionId) {
      const version = await this.ds.manager.findOne(FlowVersion, {
        where: { flowVersionId: versionId },
        select: {
          flowVersionId: true,
          data: true,
        },
        comment: '@cross-org: flow version data by FK ID — parent Flow already org-scoped',
      });
      graphData = version?.data ?? null;
    }

    // TODO(task-4.5): Wire in OrgVaultService.resolveSecretsForRun() once E2E tests exist.
    // For MVP, return an empty map — agents receive secret values via a separate
    // /internal/runs/:id/resolve-secrets endpoint.
    const resolvedSecrets: Record<string, string> = {};

    const flowRunDto = new RunSnapshotFlowRunDto();
    flowRunDto.flowRunId = flowRun.flowRunId;
    flowRunDto.flowId = flowRun.flowId;
    flowRunDto.organizationId = flowRun.organizationId;
    flowRunDto.inputs = flowRun.inputs;
    flowRunDto.timeoutSeconds = flowRun.timeoutSeconds ?? 0;
    flowRunDto.attempt = flowRun.attempt;
    flowRunDto.maxRetries = flowRun.maxRetries;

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

  // ---------------------------------------------------------------------------
  // claimStart
  // ---------------------------------------------------------------------------

  async claimStart(flowRunId: string, agentCtx: AgentContext, claim?: { runnerVersion?: string; runnerInstanceId?: string }): Promise<void> {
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
      .execute();

    if (result.affected === 0) {
      throw new ConflictException(`FlowRun ${flowRunId} could not be claimed — not QUEUED or already taken`);
    }
  }

  // ---------------------------------------------------------------------------
  // heartbeat
  // ---------------------------------------------------------------------------

  async heartbeat(flowRunId: string, agentCtx: AgentContext): Promise<void> {
    const flowRun = await this.flowRunsRead.findOne({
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

    if (flowRun.status !== RunStatusENUM.RUNNING) {
      throw new GoneException(`FlowRun ${flowRunId} is no longer RUNNING (status: ${flowRun.status})`);
    }

    await this.flowRuns.update({ flowRunId, organizationId: agentCtx.organizationId }, { heartbeatAt: new Date() });
  }

  // ---------------------------------------------------------------------------
  // applyTerminal
  // ---------------------------------------------------------------------------

  async applyTerminal(flowRunId: string, agentCtx: AgentContext, dto: RunTerminalDto): Promise<void> {
    const flowRun = await this.flowRunsRead.findOne({
      where: {
        flowRunId,
        executionTargetAgentId: agentCtx.agentId,
        organizationId: agentCtx.organizationId,
      },
    });

    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    // Idempotent no-op: if already terminal, do nothing
    if (TERMINAL_STATUSES.has(flowRun.status)) {
      return;
    }

    // Defense-in-depth: reject CANCELLED — server-initiated only. Even if
    // shared-dto's @IsIn is ever relaxed, this service guard is the authoritative
    // gate. See AGENT_REPORTABLE_TERMINAL_STATUSES comment for the follow-up.
    if (!AGENT_REPORTABLE_TERMINAL_STATUSES.has(dto.status)) {
      throw new ForbiddenException(`Agents may not self-report status '${dto.status}'. Only SUCCEEDED, FAILED, and TIMED_OUT are permitted.`);
    }

    const shouldRetry = (dto.status === RunStatusENUM.FAILED || dto.status === RunStatusENUM.TIMED_OUT) && flowRun.attempt < flowRun.maxRetries;

    if (shouldRetry) {
      // Exponential backoff with jitter: min(baseDelaySec * 2^(attempt-1), ceiling) * (1 ± jitter)
      const baseDelay = RETRY_BASE_DELAY_S * Math.pow(2, flowRun.attempt - 1);
      const cappedDelay = Math.min(baseDelay, RETRY_CEILING_S);
      const jitter = cappedDelay * RETRY_JITTER_RATIO * (Math.random() * 2 - 1);
      const delaySeconds = Math.max(0, Math.round(cappedDelay + jitter));

      const retryAvailableAt = new Date(Date.now() + delaySeconds * 1000);

      // SVC-BUG-001: compare-and-swap, not an unconditional write. The status
      // read above came from the READ REPLICA; between that read and this
      // UPDATE a server-initiated cancel (or a concurrent duplicate terminal
      // POST) can have already moved the run to a terminal status on the
      // PRIMARY. Guarding the WHERE with `status NOT IN (terminal)` makes this
      // an atomic transition (same pattern as claimStart's `status = QUEUED`
      // guard) instead of a blind clobber.
      const retryResult = await this.ds.manager
        .createQueryBuilder()
        .update(FlowRun)
        .set({
          status: RunStatusENUM.QUEUED,
          attempt: flowRun.attempt + 1,
          retryAvailableAt,
          workerId: null,
          startedAt: null,
          heartbeatAt: null,
        })
        .where('"flowRunId" = :flowRunId AND "organizationId" = :orgId AND status NOT IN (:...terminal)', {
          flowRunId,
          orgId: agentCtx.organizationId,
          terminal: [...TERMINAL_STATUSES],
        })
        .execute();

      if (retryResult.affected === 0) {
        // Idempotent no-op: the run already reached a terminal status (e.g. a
        // server-initiated cancel) between our replica read and this UPDATE —
        // do not fire run.retrying for a transition that didn't happen.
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
      return;
    }

    // Write terminal status. Normalize result/error before persisting to enforce
    // depth/key-count/size bounds (svc-01-F7: an agent can POST arbitrary payloads).
    const rawResult = dto.result && typeof dto.result === 'object' && !Array.isArray(dto.result) ? (dto.result as Record<string, unknown>) : null;
    const normalizedResult = rawResult ? normalizeMeta(rawResult, MAX_RESULT_DEPTH, MAX_RESULT_KEYS, MAX_RESULT_BYTES) : ((dto.result as object) ?? null);
    const rawError = dto.error && typeof dto.error === 'object' && !Array.isArray(dto.error) ? (dto.error as unknown as Record<string, unknown>) : null;
    const normalizedError = rawError ? normalizeMeta(rawError, MAX_RESULT_DEPTH, MAX_RESULT_KEYS, MAX_RESULT_BYTES) : (dto.error ?? null);

    // SVC-BUG-001: the idempotency check above (line ~267) reads from the READ
    // REPLICA, which can lag the primary. An unconditional UPDATE here would
    // let a stale-read agent overwrite a server-initiated CANCELLED (or race a
    // concurrent duplicate terminal POST) with SUCCEEDED/FAILED/TIMED_OUT,
    // firing the wrong terminal event. Guard the WHERE with a non-terminal
    // status compare-and-swap — same pattern as claimStart's conditional
    // `status = QUEUED` UPDATE — so the transition is atomic against the
    // PRIMARY's current status, not just the replica snapshot we read above.
    const terminalResult = await this.ds.manager
      .createQueryBuilder()
      .update(FlowRun)
      .set({
        status: dto.status,
        finishedAt: new Date(),
        result: normalizedResult,
        error: normalizedError,
      })
      .where('"flowRunId" = :flowRunId AND "organizationId" = :orgId AND status NOT IN (:...terminal)', {
        flowRunId,
        orgId: agentCtx.organizationId,
        terminal: [...TERMINAL_STATUSES],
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
    this.events.emit(mapStatusToEventName(dto.status), {
      flowRunId,
      flowId: flowRun.flowId,
      organizationId: flowRun.organizationId,
      status: dto.status,
      actorUserId: flowRun.actorUserId ?? null,
    });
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
    return (await this.gate.creditVerdict(orgId)) ?? AGENT_BUDGET_ALLOW;
  }

  // ---------------------------------------------------------------------------
  // batchCreateArtifacts — POST :flowRunId/artifacts
  // ---------------------------------------------------------------------------

  /**
   * Agent-authed equivalent of POST /internal/runs/:id/artifacts.
   *
   * Security: run-ownership is verified (executionTargetAgentId = agentId +
   * organizationId = agent.organizationId) via resolveRunOrg before any write.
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
    const orgId = await this.resolveRunOrg(flowRunId, agent);
    return this.artifactService.createBatch(orgId, flowRunId, records);
  }

  // ---------------------------------------------------------------------------
  // resolveCredentials — POST :flowRunId/resolve-credentials
  // ---------------------------------------------------------------------------

  /**
   * Resolve connector-instance credentials for an agent run.
   *
   * CRITICAL SECURITY CONTROLS:
   *  1. Run-ownership: verifies executionTargetAgentId + organizationId in a single
   *     read-replica query that also fetches flowId (avoiding a second round-trip).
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
    const flowRun = await this.flowRunsRead.findOne({
      where: {
        flowRunId,
        executionTargetAgentId: agent.agentId,
        organizationId: agent.organizationId,
      },
      select: { flowRunId: true, flowId: true, organizationId: true },
    });
    if (!flowRun) {
      throw new NotFoundException(`FlowRun ${flowRunId} not found`);
    }

    // Run-reference gate: connectorInstanceId must appear in the flow graph.
    await this.assertConnectorInstanceReferencedByRun(flowRun.flowId, agent.organizationId, connectorInstanceId);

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
   * Verify that `connectorInstanceId` appears in the flow graph referenced by
   * the run, and throw 403 if it does not.
   *
   * Accepts the already-fetched `flowId` and `organizationId` so the caller
   * doesn't pay an extra FlowRun read (the run row is loaded once in
   * `resolveCredentials` and the fields are threaded here).
   *
   * This is the key run-reference scoping control described in the Wave 4.1b spec.
   */
  private async assertConnectorInstanceReferencedByRun(flowId: string, organizationId: string, connectorInstanceId: string): Promise<void> {
    const referenced = await this.extractConnectorInstanceIdsForFlow(flowId, organizationId);
    if (!referenced.has(connectorInstanceId)) {
      // Use 403 (not 404) to avoid confirming that the connector instance exists
      // at all; an attacker probing for valid IDs gets nothing useful.
      throw new ForbiddenException(`ConnectorInstance ${connectorInstanceId} is not referenced by the run's flow graph`);
    }
  }

  /**
   * Scan all vertices in the flow's published (or draft) graph and return the set
   * of UUID-shaped string values found in each vertex's config (= `node.data`
   * minus `componentId`).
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
  private async extractConnectorInstanceIdsForFlow(flowId: string, organizationId: string): Promise<Set<string>> {
    const flow = await this.flowsRead.findOne({
      where: { flowId, organizationId },
      select: { publishedVersionId: true, draftVersionId: true },
    });
    if (!flow) {
      throw new NotFoundException(`Flow ${flowId} not found`);
    }

    const versionId = flow.publishedVersionId ?? flow.draftVersionId;
    if (!versionId) {
      // No graph at all → empty set → any resolve-credentials call will 403
      return new Set();
    }

    const version = await this.ds.manager.findOne(FlowVersion, {
      where: { flowVersionId: versionId },
      select: { data: true },
      comment: '@cross-org: flow version data by FK ID — parent Flow already org-scoped above',
    });

    const graphData = version?.data as { nodes?: Array<{ data?: Record<string, unknown> }> } | null;
    if (!graphData?.nodes) {
      return new Set();
    }

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const ids = new Set<string>();

    // svc-01-F2: recurse into nested objects/arrays so a component that stores
    // its connector reference under data.config.connectorInstanceId (or any
    // depth) is still detected. False positives (non-connector UUIDs) are
    // acceptable — the gate is an allow-list and the check in resolveCredentials
    // verifies org ownership of each id before use.
    function collectUuids(value: unknown, depth: number): void {
      if (depth > 8) return; // guard against pathological graph shapes
      if (typeof value === 'string' && uuidPattern.test(value)) {
        ids.add(value);
      } else if (Array.isArray(value)) {
        for (const item of value) collectUuids(item, depth + 1);
      } else if (value !== null && typeof value === 'object') {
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
      // Cap message + meta to prevent stream bloat
      const message = truncateString(entry.message, MAX_LOG_MESSAGE_BYTES, '[truncated]');
      // normalizeMeta enforces depth/key-count bounds before the byte-size cap
      const meta = entry.meta ? normalizeMeta(entry.meta, MAX_META_DEPTH, MAX_META_KEYS, MAX_LOG_META_BYTES) : undefined;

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
      void this.streamRedis.xadd(RUN_EVENTS_STREAM_KEY, 'MAXLEN', '~', String(STREAM_MAXLEN), '*', 'event', payload).catch((err: Error) => {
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

function truncateString(s: string, maxBytes: number, suffix: string): string {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(s);
  if (bytes.length <= maxBytes) return s;
  const cut = bytes.slice(0, maxBytes - encoder.encode(suffix).length);
  return new TextDecoder().decode(cut) + suffix;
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

  const raw = JSON.stringify(meta);
  if (raw.length > maxBytes) {
    return { _truncated: true, _reason: 'too_large', _originalBytes: raw.length };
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
