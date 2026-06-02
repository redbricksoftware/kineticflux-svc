// svc/src/agents/services/agentRuntime.service.ts
import { Injectable, NotFoundException, ConflictException, GoneException } from '@nestjs/common';
import { InjectRepository, InjectDataSource } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import type { BudgetVerdictDTO } from '@kineticflux/shared-dto';
import { FlowRun, Flow, FlowVersion, RunStatusENUM, RunSnapshotDto, RunSnapshotFlowRunDto, RunSnapshotFlowDto, RunSnapshotActorContextDto, RunTerminalDto } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { BudgetGate } from '../../budget/services/budgetGate.service.js';
import type { AgentContext } from './agentAuth.service.js';
import { mapStatusToEventName } from '../../runs/runStatusEvent.util.js';

const AGENT_BUDGET_ALLOW: BudgetVerdictDTO = {
  configured: false,
  canProceed: true,
  warningTriggered: false,
  blockedBy: null,
  currency: 'USD',
  estimatedCostCents: '0',
  remaining: { day: null, week: null, month: null, year: '0' },
};

const TERMINAL_STATUSES: ReadonlySet<string> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT]);

const RETRY_BASE_DELAY_S = parseInt(process.env.WORKER_AGENT_RETRY_BASE_DELAY_S ?? '30', 10);
const RETRY_CEILING_S = parseInt(process.env.WORKER_AGENT_RETRY_CEILING_S ?? '1800', 10);
const RETRY_JITTER_RATIO = parseFloat(process.env.WORKER_RETRY_JITTER_RATIO ?? '0.25');

@Injectable()
export class AgentRuntimeService {
  constructor(
    @InjectRepository(FlowRun) private readonly flowRuns: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly flowRunsRead: Repository<FlowRun>,
    @InjectRepository(Flow, 'read') private readonly flowsRead: Repository<Flow>,
    @InjectDataSource() private readonly ds: DataSource,
    private readonly events: KFEventEmitterV2,
    private readonly gate: BudgetGate,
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

    return snapshot;
  }

  // ---------------------------------------------------------------------------
  // claimStart
  // ---------------------------------------------------------------------------

  async claimStart(
    flowRunId: string,
    agentCtx: AgentContext,
    claim?: { runnerVersion?: string; runnerInstanceId?: string },
  ): Promise<void> {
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

    const shouldRetry = (dto.status === RunStatusENUM.FAILED || dto.status === RunStatusENUM.TIMED_OUT) && flowRun.attempt < flowRun.maxRetries;

    if (shouldRetry) {
      // Exponential backoff with jitter: min(baseDelaySec * 2^(attempt-1), ceiling) * (1 ± jitter)
      const baseDelay = RETRY_BASE_DELAY_S * Math.pow(2, flowRun.attempt - 1);
      const cappedDelay = Math.min(baseDelay, RETRY_CEILING_S);
      const jitter = cappedDelay * RETRY_JITTER_RATIO * (Math.random() * 2 - 1);
      const delaySeconds = Math.max(0, Math.round(cappedDelay + jitter));

      const retryAvailableAt = new Date(Date.now() + delaySeconds * 1000);

      await this.flowRuns.update(
        { flowRunId, organizationId: agentCtx.organizationId },
        {
          status: RunStatusENUM.QUEUED,
          attempt: flowRun.attempt + 1,
          retryAvailableAt,
          workerId: null,
          startedAt: null,
          heartbeatAt: null,
        },
      );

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

    // Write terminal status
    await this.flowRuns.update(
      { flowRunId, organizationId: agentCtx.organizationId },
      {
        status: dto.status,
        finishedAt: new Date(),
        result: (dto.result as object) ?? null,
        error: dto.error ?? null,
      },
    );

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

  async budgetCheck(flowRunId: string, agent: AgentContext): Promise<BudgetVerdictDTO> {
    const orgId = await this.resolveRunOrg(flowRunId, agent);
    return (await this.gate.verdict(orgId)) ?? AGENT_BUDGET_ALLOW;
  }
}
