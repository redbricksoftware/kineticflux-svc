import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowRunKindENUM, FlowVersion, RerunInputModeENUM, RerunVersionModeENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { Repository } from 'typeorm';
import { RerunRunRequestDTO } from '../dto/rerunRun.dto.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { hasRequiredInterfaceInputs, hasStoredInputs } from './rerunGates.js';

/**
 * Every FlowRun status a rerun may be issued from (spec 2026-07-18-rerun-ux).
 * Unlike the FAILED/TIMED_OUT/CANCELLED-only bulk-rerun surfaces (runsBulkRerun.service.ts),
 * a SUCCEEDED run is also rerunnable here — this is the single-run "rerun" affordance,
 * not the failure-recovery bulk one.
 */
export const TERMINAL_STATUSES_ALL = [RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED];

@Injectable()
export class RunsRerunService {
  constructor(
    @InjectRepository(FlowRun, 'read')
    private readonly runsReadRepo: Repository<FlowRun>,
    @InjectRepository(FlowVersion, 'read')
    private readonly flowVersionReadRepo: Repository<FlowVersion>,
    @InjectRepository(Flow, 'read')
    private readonly flowReadRepo: Repository<Flow>,
    private readonly enqueue: RunsEnqueueService,
    private readonly payloadOffload: PayloadOffloadService,
  ) {}

  async rerun(organizationId: string, flowRunId: string, body: RerunRunRequestDTO, actorUserId?: string): Promise<FlowRun> {
    // flowSnapshot is `select:false` (H5 perf) — addSelect it back so
    // versionMode=ORIGINAL can pin to the exact historical snapshot this run
    // executed. Deleted flows are out of scope here: a deleted flow's runs
    // still load fine (FlowRun carries no FK-cascade to Flow soft-delete);
    // the 404 for a deleted flow comes later, from enqueue()'s own
    // Flow read-repo lookup, which TypeORM's @DeleteDateColumn already
    // excludes soft-deleted rows from.
    const original = await this.runsReadRepo.createQueryBuilder('run').where('run.flowRunId = :flowRunId AND run.organizationId = :organizationId', { flowRunId, organizationId }).addSelect(['run.flowSnapshot']).getOne();
    if (!original) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    if (!TERMINAL_STATUSES_ALL.includes(original.status)) {
      throw new ConflictException({ code: 'RUN_NOT_TERMINAL', message: `Cannot rerun a run in status ${original.status}.` });
    }
    if (original.kind === FlowRunKindENUM.PARTIAL) {
      throw new ConflictException({ code: 'PARTIAL_RUN_NOT_RERUNNABLE', message: 'Partial runs cannot be rerun.' });
    }

    // SVC-BUG-015: when the original run's inputs were offloaded to S3, original.inputs
    // is a `{ $ref, sizeBytes }` marker. Rehydrate it before re-enqueue so a callable
    // flow's interface validation sees the real inputs instead of the marker (which would
    // otherwise fail with a spurious 422 FLOW_INPUT_VALIDATION_FAILED).
    const rehydrated = await this.payloadOffload.rehydrate(organizationId, original.inputs);

    const inputMode = body.inputMode ?? (hasStoredInputs(rehydrated) ? RerunInputModeENUM.ORIGINAL : RerunInputModeENUM.NONE);
    if (inputMode === RerunInputModeENUM.ORIGINAL && !hasStoredInputs(rehydrated)) {
      throw new BadRequestException({ code: 'NO_ORIGINAL_INPUTS', message: 'This run has no stored inputs to replay.' });
    }
    if (inputMode === RerunInputModeENUM.NONE) {
      const version = original.flowVersionId ? await this.flowVersionReadRepo.findOne({ where: { flowVersionId: original.flowVersionId, organizationId }, select: { flowVersionId: true, flowInterface: true } }) : null;
      // spec D1: judge required-ness against the graph that will RUN — CURRENT
      // mode runs the flow's currently published version, ORIGINAL replays
      // this run's own version's interface.
      const iface: FlowInterfaceDTO | null = body.versionMode === RerunVersionModeENUM.ORIGINAL ? (version?.flowInterface ?? null) : await this.loadPublishedInterface(organizationId, original.flowId);
      if (hasRequiredInterfaceInputs(iface)) {
        throw new ConflictException({ code: 'FLOW_REQUIRES_INPUT', message: 'This flow declares required inputs — rerun with the original data instead.' });
      }
    }

    const versionMode = body.versionMode ?? RerunVersionModeENUM.CURRENT;
    let versionSource: { flowVersionId: string; snapshot: object } | undefined;
    if (versionMode === RerunVersionModeENUM.ORIGINAL) {
      if (!original.flowVersionId || !original.flowSnapshot) {
        throw new ConflictException({ code: 'ORIGINAL_VERSION_UNAVAILABLE', message: 'The original version snapshot is unavailable for this run.' });
      }
      versionSource = { flowVersionId: original.flowVersionId, snapshot: original.flowSnapshot };
    }

    return this.enqueue.enqueue({
      organizationId,
      flowId: original.flowId,
      actorUserId,
      inputs: body.inputs ?? (inputMode === RerunInputModeENUM.ORIGINAL ? rehydrated : {}),
      triggeredBy: RunTriggerENUM.MANUAL_RERUN,
      triggerId: null,
      parentFlowRunId: original.flowRunId,
      rootFlowRunId: original.rootFlowRunId ?? original.flowRunId,
      timeoutSeconds: original.timeoutSeconds ?? undefined,
      priorityTier: original.priorityTier,
      autoRetry: original.autoRetry,
      maxRetries: original.maxRetries,
      versionSource,
    });
  }

  /** The flow's currently PUBLISHED version's typed I/O contract; null when unpublished or not found. */
  private async loadPublishedInterface(organizationId: string, flowId: string): Promise<FlowInterfaceDTO | null> {
    const flow = await this.flowReadRepo.findOne({ where: { flowId, organizationId }, select: { flowId: true, publishedVersionId: true } });
    if (!flow?.publishedVersionId) return null;
    const version = await this.flowVersionReadRepo.findOne({ where: { flowVersionId: flow.publishedVersionId, organizationId }, select: { flowVersionId: true, flowInterface: true } });
    return version?.flowInterface ?? null;
  }
}
