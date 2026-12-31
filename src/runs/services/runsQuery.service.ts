import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow, FlowDiagnosis, FlowRun, FlowRunKindENUM, FlowVersion, RerunOptionsDTO, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { Repository } from 'typeorm';
import { ListRunsQueryDTO } from '../dto/listRuns.dto.js';
import { FlowFilterOptionDTO } from '../dto/flowFilterOption.dto.js';
import { billableCompute, type ComputeAttempt } from '../billableCompute.js';
import { findFlowInputTriggerVertexId } from '../../flows/services/flowInterface.util.js';
import { rerunsInPlaceOf, STATUSES_FOR_BULK_RERUN } from './rerunOnce.js';
import { LIST_ERRORS_SQL, type ListedError, shortErrorOf } from './listErrors.js';
import { hasRequiredInterfaceInputs, hasStoredInputs } from './rerunGates.js';
import { TERMINAL_STATUSES_ALL } from './runsRerun.service.js';
import { waitingForSteps } from './waitingForSteps.js';

/** `wasRerun` is there for failed, timed-out and cancelled runs. */
export type ListedRun = FlowRun & { wasRerun?: boolean };

/** What `getStatus` tells of a run. */
export interface RunProgress extends Pick<FlowRun, 'flowRunId' | 'status' | 'startedAt' | 'finishedAt'> {
  hasError: boolean;
}

@Injectable()
export class RunsQueryService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
    @InjectRepository(Flow, 'read')
    private readonly flowReadRepo: Repository<Flow>,
    @InjectRepository(FlowVersion, 'read')
    private readonly flowVersionReadRepo: Repository<FlowVersion>,
    @InjectRepository(FlowDiagnosis, 'read')
    private readonly diagnosisReadRepo: Repository<FlowDiagnosis>,
  ) {}

  async get(organizationId: string, flowRunId: string, opts?: { flowId?: string; includeRerunOptions?: boolean }): Promise<FlowRun> {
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
      // The graph of the version is in flowSnapshot already (svc-097-06).
      .leftJoin('run.flowVersion', 'flowVersion')
      .addSelect(['flowVersion.flowVersionId', 'flowVersion.versionNumber', 'run.flowSnapshot', 'run.result', 'run.seedOutputs', 'run.vertexConfigHashes']);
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

    // Opt-in only (svc-rerun-t4fix): computing this costs 2 extra read-replica
    // queries (Flow + FlowVersion). The REST run-detail route opts in explicitly.
    if (opts?.includeRerunOptions) {
      row.rerunOptions = await this.computeRerunOptions(organizationId, row);
      Object.assign(row, await this.computeOf(organizationId, flowRunId));
      row.waitingForSteps = await waitingForSteps(this.runsReadRepo, row);
    }

    return row;
  }

  /** How a run is doing, for those who ask again and again: without its graph and its outputs (svc-097-06). */
  async getStatus(organizationId: string, flowRunId: string, opts?: { flowId?: string }): Promise<RunProgress> {
    const run = await this.runsReadRepo.findOne({
      where: { flowRunId, organizationId, ...(opts?.flowId ? { flowId: opts.flowId } : {}) },
      select: { flowRunId: true, status: true, startedAt: true, finishedAt: true, error: true },
    });
    if (!run) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    return { flowRunId: run.flowRunId, status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, hasError: !!run.error };
  }

  /** What the run is charged for (`billableCompute`), and the attempts that this comes from. None for a run from before they were recorded. */
  private async computeOf(organizationId: string, flowRunId: string): Promise<{ computeAttempts: ComputeAttempt[]; billableComputeMs: number | null }> {
    const [run] = await this.runsReadRepo.query<Array<{ computeAttempts: ComputeAttempt[] | null }>>(`SELECT "computeAttempts" FROM "flow_runs" WHERE "flowRunId" = $1 AND "organizationId" = $2`, [flowRunId, organizationId]);
    const computeAttempts = run?.computeAttempts ?? [];
    return { computeAttempts, billableComputeMs: billableCompute(computeAttempts) };
  }

  /**
   * Rerun preflight (spec 2026-07-18-rerun-ux D7) — computed at read time,
   * never persisted. Mirrors the gates RunsRerunService enforces server-side
   * so the UI never offers an action POST /rerun would reject.
   */
  private async computeRerunOptions(organizationId: string, row: FlowRun): Promise<RerunOptionsDTO> {
    // withDeleted: true so a soft-deleted flow is still visible here — flowDeleted
    // must read TRUE for it, not "flow not found". Mirrors the soft-delete
    // visibility pattern used by listFlowFilterOptions/webhookIngress.
    const flow = await this.flowReadRepo.findOne({
      where: { flowId: row.flowId, organizationId },
      select: { flowId: true, publishedVersionId: true, standardFields: { deletedDate: true } },
      withDeleted: true,
    });
    const flowDeleted = !flow || Boolean(flow.standardFields?.deletedDate);
    const publishedVersionId = flow?.publishedVersionId ?? null;
    const flowPublished = Boolean(publishedVersionId);
    const versionDiffers = row.flowVersionId !== publishedVersionId;

    // The run's OWN version interface — always resolved by row.flowVersionId.
    // Governs flowRequiresInputOriginal (gates versionMode=ORIGINAL for
    // inputMode=NONE, mirroring RunsRerunService.rerun's own
    // `body.versionMode === ORIGINAL` gate) and, when the flow is unpublished,
    // ALSO flowRequiresInput itself — spec D3 says versionMode=ORIGINAL is the
    // only runnable mode then, so it's what governs inputMode=NONE too.
    const originalVersion = row.flowVersionId ? await this.flowVersionReadRepo.findOne({ where: { flowVersionId: row.flowVersionId, organizationId }, select: { flowVersionId: true, flowInterface: true } }) : null;
    const originalIface: FlowInterfaceDTO | null = originalVersion?.flowInterface ?? null;
    const flowRequiresInputOriginal = hasRequiredInterfaceInputs(originalIface);

    // Published version's interface — a SEPARATE fetch only when it's actually
    // a different version (versionDiffers); reuse originalIface otherwise
    // instead of querying the same FlowVersion row twice.
    let iface: FlowInterfaceDTO | null = originalIface;
    if (flowPublished && versionDiffers) {
      const publishedVersion = await this.flowVersionReadRepo.findOne({ where: { flowVersionId: publishedVersionId!, organizationId }, select: { flowVersionId: true, flowInterface: true } });
      iface = publishedVersion?.flowInterface ?? null;
    }
    const flowRequiresInput = flowPublished ? hasRequiredInterfaceInputs(iface) : flowRequiresInputOriginal;

    const flowInputTriggerVertexId = row.flowSnapshot ? findFlowInputTriggerVertexId(row.flowSnapshot) : null;

    return {
      rerunnable: TERMINAL_STATUSES_ALL.includes(row.status) && row.kind === FlowRunKindENUM.FULL && !flowDeleted,
      hasOriginalInputs: hasStoredInputs(row.inputs, flowInputTriggerVertexId),
      flowRequiresInput,
      flowRequiresInputOriginal,
      versionDiffers,
      flowDeleted,
      flowPublished,
    };
  }

  /**
   * Scalar columns the Logs list view needs. We deliberately project AWAY the
   * heavy jsonb columns (`inputs`, `flowSnapshot`, `result`, `vertexConfigHashes`,
   * `seedOutputs`; of `error` a short form, see `attachErrors`) — a flowSnapshot alone can be hundreds of KB, and a
   * 50-row page would otherwise ship megabytes of graph JSON nobody renders.
   * Full payloads are available via `get(orgId, flowRunId)`.
   */
  private static readonly LIST_COLUMNS: ReadonlyArray<keyof FlowRun> = [
    'flowRunId',
    'organizationId',
    'flowId',
    'parentFlowRunId',
    'rootFlowRunId',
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
    'rescueAttempt',
    'executionTargetAgentId',
    'retryAvailableAt',
    'totalCostMicros',
    'unpricedCallCount',
  ];

  async list(organizationId: string, q: ListRunsQueryDTO): Promise<ListedRun[]> {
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
    const rows: ListedRun[] = await qb.getMany();
    if (rows.length === 0) return rows;

    await this.attachChainCounts(organizationId, rows);
    await this.attachHasDiagnosis(organizationId, rows);
    await this.attachErrors(organizationId, rows);
    await this.attachWasRerun(organizationId, rows);
    return rows;
  }

  /** So that "rerun all failed" does not offer runs that the bulk rerun refuses. */
  private async attachWasRerun(organizationId: string, rows: ListedRun[]): Promise<void> {
    const failed = rows.filter((r) => STATUSES_FOR_BULK_RERUN.includes(r.status));
    if (failed.length === 0) return;
    const reruns = await rerunsInPlaceOf(
      this.runsReadRepo,
      organizationId,
      failed.map((r) => r.flowRunId),
    );
    for (const r of failed) r.wasRerun = reruns.has(r.flowRunId);
  }

  /**
   * Chain badge (spec D4) — one grouped query over the page's distinct chain
   * roots, org-scoped, instead of N+1 per-row lookups. Mutates `rows` in place.
   * chainCount = 1 for a run with no chain (root has no other members).
   */
  private async attachChainCounts(organizationId: string, rows: FlowRun[]): Promise<void> {
    const roots = [...new Set(rows.map((r) => r.rootFlowRunId ?? r.flowRunId))];
    const counts = await this.runsReadRepo
      .createQueryBuilder('run')
      .select('COALESCE(run.rootFlowRunId, run.flowRunId)', 'root')
      .addSelect('COUNT(*)', 'n')
      .where('run.organizationId = :orgId', { orgId: organizationId })
      .andWhere('(run.rootFlowRunId IN (:...roots) OR run.flowRunId IN (:...roots))', { roots })
      .groupBy('COALESCE(run.rootFlowRunId, run.flowRunId)')
      .getRawMany<{ root: string; n: string }>();
    const countByRoot = new Map(counts.map((c) => [c.root, Number(c.n)]));

    for (const r of rows) {
      r.chainCount = countByRoot.get(r.rootFlowRunId ?? r.flowRunId) ?? 1;
    }
  }

  /** Why each run of the page failed, for the list: without a stack, and no more than one line and a few details (web-914-01). */
  private async attachErrors(organizationId: string, rows: FlowRun[]): Promise<void> {
    const failed = rows.filter((r) => r.status === RunStatusENUM.FAILED || r.status === RunStatusENUM.TIMED_OUT);
    if (failed.length === 0) return;
    const errors = await this.runsReadRepo.query<Array<{ flowRunId: string; error: ListedError }>>(LIST_ERRORS_SQL, [organizationId, failed.map((r) => r.flowRunId)]);
    const errorByRun = new Map(errors.map((e) => [e.flowRunId, shortErrorOf(e.error)]));
    for (const r of failed) r.error = errorByRun.get(r.flowRunId) ?? null;
  }

  /**
   * hasDiagnosis badge (AUTODIAG task 5) — one grouped raw query over the
   * page's distinct flowRunIds, org-scoped, instead of N+1 per-row lookups.
   * Mutates `rows` in place, setting hasDiagnosis explicitly true/false on
   * every row (never left undefined). Raw parameterized SQL (not the
   * QueryBuilder DSL) — `= ANY($2)` against the page's flowRunId array.
   */
  private async attachHasDiagnosis(organizationId: string, rows: FlowRun[]): Promise<void> {
    const flowRunIds = rows.map((r) => r.flowRunId);
    const diagnosed = await this.diagnosisReadRepo.query<Array<{ flowRunId: string }>>('SELECT DISTINCT "flowRunId" FROM flow_diagnoses WHERE "organizationId" = $1 AND "flowRunId" = ANY($2)', [organizationId, flowRunIds]);
    const diagnosedIds = new Set(diagnosed.map((d) => d.flowRunId));
    for (const r of rows) {
      r.hasDiagnosis = diagnosedIds.has(r.flowRunId);
    }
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
      .andWhere('run.triggeredBy != :templateTest', { templateTest: RunTriggerENUM.TEMPLATE_TEST })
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
