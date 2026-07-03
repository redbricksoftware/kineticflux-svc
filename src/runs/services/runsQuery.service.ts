import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow, FlowRun, RunStatusENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { ListRunsQueryDTO } from '../dto/listRuns.dto.js';
import { FlowFilterOptionDTO } from '../dto/flowFilterOption.dto.js';

@Injectable()
export class RunsQueryService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
  ) {}

  async get(organizationId: string, flowRunId: string, opts?: { flowId?: string }): Promise<FlowRun> {
    // Detail endpoint: return the full row INCLUDING the heavy `select: false`
    // jsonb (flowSnapshot/result/seedOutputs/vertexConfigHashes) so the response
    // contract is unchanged from before H5. This is a single-row fetch, so the
    // TOAST read is fine here — the bulk `list()` path (LIST_COLUMNS) is what H5
    // protects. addSelect augments the default projection (all select:true cols).
    //
    // svc-07-F1: when a flowId is supplied (MCP/Assist path) constrain to that flow
    // so the MCP dispatcher's flow→org ownership check actually binds the row returned.
    const qb = this.runsReadRepo
      .createQueryBuilder('run')
      .where('run.flowRunId = :flowRunId', { flowRunId })
      .andWhere('run.organizationId = :organizationId', { organizationId })
      .leftJoinAndSelect('run.flowVersion', 'flowVersion')
      .addSelect(['run.flowSnapshot', 'run.result', 'run.seedOutputs', 'run.vertexConfigHashes']);
    if (opts?.flowId) {
      qb.andWhere('run.flowId = :flowId', { flowId: opts.flowId });
    }
    const row = await qb.getOne();
    if (!row) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);

    // WEB-ARCH-003: flowVersionNumber is now a declared field on FlowRun
    // (shared-dto) instead of an undeclared cross-service contract — no cast
    // needed to assign it.
    if (row.flowVersion) {
      row.flowVersionNumber = row.flowVersion.versionNumber;
    }

    return row;
  }

  /**
   * Scalar columns the Logs list view needs. We deliberately project AWAY the
   * heavy jsonb columns (`inputs`, `flowSnapshot`, `result`, `vertexConfigHashes`,
   * `seedOutputs`, `error`) — a flowSnapshot alone can be hundreds of KB, and a
   * 50-row page would otherwise ship megabytes of graph JSON nobody renders.
   * Full payloads are available via `get(orgId, flowRunId)`.
   */
  private static readonly LIST_COLUMNS: ReadonlyArray<keyof FlowRun> = [
    'flowRunId',
    'organizationId',
    'flowId',
    'parentFlowRunId',
    'flowVersionId',
    'triggerId',
    'status',
    'triggeredBy',
    'actorUserId',
    'priorityTier',
    'kind',
    'targetVertexId',
    'attempt',
    'maxRetries',
    'autoRetry',
    'timeoutSeconds',
    'workerId',
    'startedAt',
    'finishedAt',
    'heartbeatAt',
    'enqueuedAt',
    'enqueueNonce',
    'rescueAttempt',
    'executionTargetAgentId',
    'retryAvailableAt',
    'totalCostMicros',
  ];

  async list(organizationId: string, q: ListRunsQueryDTO): Promise<FlowRun[]> {
    const qb = this.runsReadRepo.createQueryBuilder('run');
    qb.select(RunsQueryService.LIST_COLUMNS.map((c) => `run.${c}`));
    qb.andWhere('run.organizationId = :orgId', { orgId: organizationId });

    if (q.flowId) {
      qb.andWhere('run.flowId = :flowId', { flowId: q.flowId });
    }
    if (q.status) {
      qb.andWhere('run.status = :status', { status: q.status });
    }
    if (q.exhausted === true && q.status === RunStatusENUM.FAILED) {
      qb.andWhere('run.attempt >= run.maxRetries');
    }
    qb.orderBy('run.enqueuedAt', 'DESC');
    qb.take(q.limit ?? 50);
    qb.skip(q.offset ?? 0);
    return qb.getMany();
  }

  /**
   * Returns distinct flows that have at least one FlowRun for the org.
   * Intentionally surfaces soft-deleted flows — the Logs UI needs them so users
   * can find their historical runs. N3: deletedDate is a @DeleteDateColumn, so a
   * Flow JOIN auto-appends `flow.deletedDate IS NULL`; `.withDeleted()` disables
   * that so deleted flows still appear. The output alias stays `deletedAt` to
   * keep the FlowFilterOptionDTO contract stable.
   */
  async listFlowFilterOptions(organizationId: string): Promise<FlowFilterOptionDTO[]> {
    const rows = await this.runsReadRepo
      .createQueryBuilder('run')
      .withDeleted()
      // svc-flows-runs-5: belt-and-braces — constrain the Flow JOIN to the SAME org
      // as the run. `run` is already org-scoped (the WHERE below) and `flowId` is a
      // global PK, so this is redundant today; but it closes a latent cross-org
      // name-leak if a FlowRun↔Flow org invariant ever breaks (bad clone/rerun path).
      .innerJoin(Flow, 'flow', 'flow.flowId = run.flowId AND flow.organizationId = run.organizationId')
      .select('flow.flowId', 'flowId')
      .addSelect('flow.name', 'name')
      .addSelect('flow.standardFields.deletedDate', 'deletedAt')
      .where('run.organizationId = :orgId', { orgId: organizationId })
      .groupBy('flow.flowId')
      .addGroupBy('flow.name')
      .addGroupBy('flow.standardFields.deletedDate')
      .orderBy('flow.name', 'ASC')
      .getRawMany<{ flowId: string; name: string; deletedAt: Date | null }>();

    return rows.map((r) => ({
      flowId: r.flowId,
      name: r.name,
      deletedAt: r.deletedAt ? new Date(r.deletedAt) : null,
    }));
  }
}
