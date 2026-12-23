import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RunStatusENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import type { PostAdminFlowComputeDTO } from '@kineticflux/shared-dto/token-svc/flowCompute.dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TokenSvcClientService } from '../../token-svc/services/token-svc-client.service.js';
import { isOrgNotProvisioned, isPermanentTokenSvcError } from '../../token-svc/tokenSvcErrorClass.js';

/**
 * The two failure arms are distinct because the sweep batches oldest-first: a
 * permanently-rejected run sits at the head of every future batch forever, so
 * breaking the batch on it would starve every run behind it. Only a transient
 * failure means "token-svc is down, stop trying this tick". `failed_unknown_org`
 * is permanent for every run of the organization until it is provisioned.
 */
export type FlowComputeChargeOutcome = 'charged' | 'skipped_not_found' | 'skipped_not_started' | 'skipped_already_charged' | 'skipped_not_terminal' | 'failed_permanent' | 'failed_unknown_org' | 'failed_transient';

/**
 * The statuses a run can be charged in. Exported because the catch-up sweep
 * selects on exactly this set — if the two drifted, the sweep would either keep
 * re-selecting runs this service refuses to charge or stop finding a whole
 * status' worth of them.
 */
export const TERMINAL_STATUSES: ReadonlySet<RunStatusENUM> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);

/**
 * Charges a finished flow run's compute time in flux credits.
 *
 * Called from two places that deliberately race: the terminal-run event
 * listener (the common case) and the catch-up sweep (the durability net). Both
 * are safe because token-svc keys the debit on the flowRunId, so the second one
 * to arrive is a no-op that returns the first one's event.
 *
 * Charge scope (bryced ruling 2026-08-01 #2): every terminal run that actually
 * STARTED, priced on `finishedAt − startedAt`. A run that was queued and then
 * cancelled without ever starting consumed no compute and is free. Failed,
 * timed-out and cancelled-mid-run runs did consume compute and are charged. A
 * rerun is a new flowRunId, hence a new charge.
 */
@Injectable()
export class FlowComputeChargeService {
  private readonly log = new Logger(FlowComputeChargeService.name);

  constructor(
    @InjectRepository(FlowRun) private readonly runWrite: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly runRead: Repository<FlowRun>,
    private readonly tokenSvc: TokenSvcClientService,
    private readonly events: KFEventEmitterV2,
  ) {}

  /**
   * Never throws — both callers are fire-and-forget, and one of them sits on a
   * synchronous event bus where a rejection would surface as a process-level
   * warning far from its cause. Failures come back as an outcome instead.
   */
  async chargeForRun(flowRunId: string, organizationId: string): Promise<FlowComputeChargeOutcome> {
    try {
      // Read replica: a charge that the sweep just landed may not be visible
      // here yet, but posting it twice is a no-op on token-svc's side, so
      // replica lag costs an extra round-trip and never an extra credit.
      // The explicit select keeps `flowSnapshot` (select:false, the whole graph
      // blob) off this path.
      const run = await this.runRead.findOne({
        where: { flowRunId, organizationId },
        select: { flowRunId: true, flowId: true, organizationId: true, status: true, startedAt: true, finishedAt: true, computeChargedAt: true },
      });

      if (!run) {
        this.log.warn(`flow-compute charge: run ${flowRunId} not found for org ${organizationId} — skipping`);
        return 'skipped_not_found';
      }
      if (run.computeChargedAt) return 'skipped_already_charged';
      if (!TERMINAL_STATUSES.has(run.status)) return 'skipped_not_terminal';
      if (!run.startedAt) return 'skipped_not_started';

      // `finishedAt` is set by all seven terminal writers; the fallback is belt.
      // Math.max guards a clock-skewed pair rather than posting a negative the
      // DTO would 400 on.
      const finishedAt = run.finishedAt ?? new Date();
      const durationMs = Math.max(0, finishedAt.getTime() - run.startedAt.getTime());

      const body: PostAdminFlowComputeDTO = {
        orgId: organizationId,
        flowRunId,
        durationMs: String(durationMs),
        occurredAt: finishedAt.toISOString(),
        idempotencyKey: flowRunId,
        metadata: { status: run.status, flowId: run.flowId },
      };

      const result = await this.tokenSvc.recordFlowComputeAdmin(body);

      // Stamp AFTER the accepted POST. A crash in between leaves the marker NULL,
      // which is exactly what the sweep re-drives; its replay no-ops on token-svc
      // and lands the stamp on the second pass.
      await this.runWrite.update({ flowRunId, organizationId }, { computeChargedAt: new Date() });

      await this.events.sendMessage('run.compute_charged', {
        flowRunId,
        organizationId,
        flowComputeEventId: result.id,
        creditsChargedMicro: result.creditsChargedMicro,
        durationMs: body.durationMs,
        replayed: result.replayed,
      });

      return 'charged';
    } catch (err) {
      const detail = `run=${flowRunId} org=${organizationId}: ${err instanceof Error ? err.message : String(err)}`;
      if (isPermanentTokenSvcError(err)) {
        // Our defect — a malformed body cannot be fixed by resending it. Leave
        // the marker NULL so the run stays visibly uncharged rather than being
        // written off silently, and log loudly enough to be found.
        this.log.error(`flow-compute charge REJECTED by token-svc (permanent — run stays uncharged) ${detail}`);
        return isOrgNotProvisioned(err) ? 'failed_unknown_org' : 'failed_permanent';
      }
      this.log.warn(`flow-compute charge failed (transient — sweep will retry) ${detail}`);
      return 'failed_transient';
    }
  }
}
