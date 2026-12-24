import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowRunKindENUM, FlowVersion, RerunInputModeENUM, RerunVersionModeENUM, RunStatusENUM, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { FlowInterfaceDTO } from '@kineticflux/shared-dto/runs/flowInterface.dto';
import { Repository } from 'typeorm';
import { RerunRunRequestDTO } from '../dto/rerunRun.dto.js';
import { RunsEnqueueService } from './runsEnqueue.service.js';
import { PayloadOffloadService } from '../../payloadOffload/services/payloadOffload.service.js';
import { hasRequiredInterfaceInputs, hasStoredInputs } from './rerunGates.js';
import { findFlowInputTriggerVertexId } from '../../flows/services/flowInterface.util.js';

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

  /**
   * `options.autoRetry: false` is for a caller that waits for the result. Otherwise the new run does as the original did.
   * `options.expectedVersionId`: run this published version or none (svc-016-06). It says nothing about the original version.
   */
  async rerun(organizationId: string, flowRunId: string, body: RerunRunRequestDTO, actorUserId?: string, options: { autoRetry?: boolean; expectedVersionId?: string } = {}): Promise<FlowRun> {
    // flowSnapshot is `select:false` (H5 perf) — addSelect it back so
    // versionMode=ORIGINAL can pin to the exact historical snapshot this run
    // executed. Deleted flows are out of scope here: a deleted flow's runs
    // still load fine (FlowRun carries no FK-cascade to Flow soft-delete);
    // the 404 for a deleted flow comes later, from enqueue()'s own
    // Flow read-repo lookup, which TypeORM's @DeleteDateColumn already
    // excludes soft-deleted rows from.
    const original = await this.runsReadRepo.createQueryBuilder('run').where('run.flowRunId = :flowRunId AND run.organizationId = :organizationId', { flowRunId, organizationId }).addSelect(['run.flowSnapshot', 'run.offloadedInputsKey']).getOne();
    if (!original) throw new NotFoundException(`FlowRun not found: ${flowRunId}`);
    if (!TERMINAL_STATUSES_ALL.includes(original.status)) {
      throw new ConflictException({ code: 'RUN_NOT_TERMINAL', message: `Cannot rerun a run in status ${original.status}.` });
    }
    // ALLOWLIST, not a blocklist: only a FULL run is rerunnable. This mirrors
    // how `rerunnable` is computed for the run-history row
    // (runsQuery.service.ts, `=== FULL`), so the flag the UI renders and the
    // rule this service enforces can never disagree — and an unrecognized
    // future kind is refused rather than silently rerun as a full run.
    // Adding SINGLE_VERTEX exposed the difference: under the previous
    // `=== PARTIAL` blocklist a single-vertex test run would have passed this
    // gate and been rerun as a FULL run against its synthetic one-node
    // snapshot.
    if (original.kind !== FlowRunKindENUM.FULL) {
      throw new ConflictException(
        original.kind === FlowRunKindENUM.PARTIAL ? { code: 'PARTIAL_RUN_NOT_RERUNNABLE', message: 'Partial runs cannot be rerun.' } : { code: 'RUN_KIND_NOT_RERUNNABLE', message: `Runs of kind ${original.kind} cannot be rerun.` },
      );
    }

    // FIX (rerun-ux round-2, owner decision): body.inputs is a de-facto third
    // input mode — when the caller supplies it, it bypasses BOTH input-mode
    // gates (NO_ORIGINAL_INPUTS, FLOW_REQUIRES_INPUT) and their whole
    // default-resolution machinery entirely, including the rehydrate/interface
    // lookups gating depends on. The supplied inputs flow straight to
    // enqueue(), which still runs its own callable-interface validation
    // (422 on mismatch) as the correctness guard. Version-mode gates below
    // are unaffected and still apply.
    let effectiveInputs: object;
    let replay = false;
    if (body.inputs !== undefined) {
      effectiveInputs = body.inputs;
    } else {
      // SVC-BUG-015: when the original run's inputs were offloaded to S3, original.inputs
      // is a `{ $ref, sizeBytes }` marker. Rehydrate it before re-enqueue so a callable
      // flow's interface validation sees the real inputs instead of the marker (which would
      // otherwise fail with a spurious 422 FLOW_INPUT_VALIDATION_FAILED).
      const rehydrated = (await this.payloadOffload.inputsOf(original)) ?? {};

      // Same vertex-keyed-wrapper id enqueue() uses (findFlowInputTriggerVertexId) so
      // hasStoredInputs can tell the callable wrapper apart from a graph-shaped payload
      // that merely happens to have one object-valued key (e.g. a webhook body).
      const flowInputTriggerVertexId = original.flowSnapshot ? findFlowInputTriggerVertexId(original.flowSnapshot) : null;

      const inputMode = body.inputMode ?? (hasStoredInputs(rehydrated, flowInputTriggerVertexId) ? RerunInputModeENUM.ORIGINAL : RerunInputModeENUM.NONE);
      if (inputMode === RerunInputModeENUM.ORIGINAL && !hasStoredInputs(rehydrated, flowInputTriggerVertexId)) {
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
      replay = inputMode === RerunInputModeENUM.ORIGINAL;
      effectiveInputs = replay ? rehydrated : {};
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
      inputs: effectiveInputs,
      replay,
      // Whose conversation it was belongs to the inputs: the Memory step fails without it (svc-098-02).
      ...(replay && { sessionId: original.sessionId, principalId: original.principalId }),
      triggeredBy: RunTriggerENUM.MANUAL_RERUN,
      triggerId: null,
      parentFlowRunId: original.flowRunId,
      rootFlowRunId: original.rootFlowRunId ?? original.flowRunId,
      timeoutSeconds: original.timeoutSeconds ?? undefined,
      priorityTier: original.priorityTier,
      autoRetry: options.autoRetry ?? original.autoRetry,
      maxRetries: original.maxRetries,
      versionSource,
      expectedVersionId: versionSource ? undefined : options.expectedVersionId,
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
