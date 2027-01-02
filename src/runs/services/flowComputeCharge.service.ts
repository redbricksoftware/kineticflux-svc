import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { RunStatusENUM } from '@kineticflux/shared-dto/enums/flowRun.enum';
import { FlowRun } from '@kineticflux/shared-dto/runs/flowRun.entity';
import { cleanAndCut } from '../../shared/cleanAndCut.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { UsageMetersService } from '../../token-svc/services/usageMeters.service.js';
import { meterRefusalOf } from '../../token-svc/tokenSvcErrorClass.js';
import { billableCompute, allFree, type ComputeAttempt } from '../billableCompute.js';
import { RefusedFlowCompute } from '../entities/refusedFlowCompute.entity.js';
import { isTokenSvcEnabled } from '../../shared/config/optionalServices.js';

/**
 * `failed_transient`: token-svc or the database is away, so the sweep stops for now. The two
 * `refused_*` are answers about this run, or about every run of its organization: the sweep
 * goes on with the others.
 */
export type FlowComputeChargeOutcome = 'charged' | 'free_platform_fault' | 'free_no_billing' | 'skipped_not_found' | 'skipped_not_started' | 'skipped_already_charged' | 'skipped_not_terminal' | 'refused_run' | 'refused_organization' | 'failed_transient';

/** After the first refusal, doubled with each one up to the second number: ten take about four and a half days. */
const REFUSED_WAIT_SECONDS = [900, 86_400] as const;
export const MAX_REFUSALS = 10;

/**
 * The statuses a run can be charged in. Exported because the catch-up sweep
 * selects on exactly this set — if the two drifted, the sweep would either keep
 * re-selecting runs this service refuses to charge or stop finding a whole
 * status' worth of them.
 */
export const TERMINAL_STATUSES: ReadonlySet<RunStatusENUM> = new Set([RunStatusENUM.SUCCEEDED, RunStatusENUM.FAILED, RunStatusENUM.TIMED_OUT, RunStatusENUM.CANCELLED]);

interface EndedRun {
  flowId: string;
  status: RunStatusENUM;
  startedAt: Date | null;
  finishedAt: Date | null;
  computeChargedAt: Date | null;
  computeAttempts: ComputeAttempt[] | null;
}

/**
 * Counts a finished flow run's compute time on the `flow-compute` meter of token-svc.
 *
 * Called from two places that deliberately race: the terminal-run event
 * listener (the common case) and the catch-up sweep (the durability net). Both
 * are safe because token-svc knows the event by the flowRunId, so the second one
 * to arrive is a no-op that returns the first one's event.
 *
 * Charge scope (bryced ruling 2026-08-01 #2): every terminal run that actually
 * STARTED. A run that was queued and then cancelled without ever starting consumed
 * no compute and is free. Failed, timed-out and cancelled-mid-run runs did consume
 * compute and are charged. A rerun is a new flowRunId, hence a new charge.
 *
 * The amount (D44, `billableCompute`): of the first three attempts all work that was kept and
 * the longest of what was repeated, and every further one in full, but none that was lost
 * through a fault of ours. It is on the row since the write that ended the run, so the
 * listener and the sweep come to the same amount. A run that ended before attempts were
 * recorded pays `finishedAt − startedAt`.
 */
@Injectable()
export class FlowComputeChargeService {
  private readonly log = new Logger(FlowComputeChargeService.name);

  constructor(
    @InjectRepository(FlowRun) private readonly runWrite: Repository<FlowRun>,
    @InjectRepository(FlowRun, 'read') private readonly runRead: Repository<FlowRun>,
    private readonly meters: UsageMetersService,
    private readonly events: KFEventEmitterV2,
    @InjectRepository(RefusedFlowCompute) private readonly refusedRuns: Repository<RefusedFlowCompute>,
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
      // One statement, so that the attempts are those of the status that it reads.
      const [run] = await this.runRead.query<EndedRun[]>(`SELECT "flowId", "status", "startedAt", "finishedAt", "computeChargedAt", "computeAttempts" FROM "flow_runs" WHERE "flowRunId" = $1 AND "organizationId" = $2`, [flowRunId, organizationId]);

      if (!run) {
        this.log.warn(`flow-compute charge: run ${flowRunId} not found for org ${organizationId} — skipping`);
        return 'skipped_not_found';
      }
      if (run.computeChargedAt) return 'skipped_already_charged';
      if (!TERMINAL_STATUSES.has(run.status)) return 'skipped_not_terminal';
      if (!isTokenSvcEnabled()) {
        // Marked all the same: whoever adds token-svc later pays for the runs from then on, not for these.
        await this.settled(flowRunId, organizationId);
        return 'free_no_billing';
      }
      const attempts = run.computeAttempts ?? [];
      const billable = billableCompute(attempts);
      if (billable === null && !run.startedAt) return 'skipped_not_started';
      if (billable !== null && allFree(attempts)) {
        await this.settled(flowRunId, organizationId);
        this.log.log(`flow-compute charge: run ${flowRunId} was lost by the platform — nothing to charge`);
        return 'free_platform_fault';
      }

      // `finishedAt` is set by all seven terminal writers; the fallback is belt.
      // Math.max guards a clock-skewed pair rather than posting a negative the
      // DTO would 400 on.
      const finishedAt = run.finishedAt ?? new Date();
      const durationMs = billable ?? Math.max(0, finishedAt.getTime() - run.startedAt!.getTime());

      const { blocks, event } = await this.meters.recordFlowCompute({
        orgId: organizationId,
        flowRunId,
        durationMs,
        occurredAt: finishedAt.toISOString(),
        dimensions: { flowId: run.flowId, status: run.status, attempts: Math.max(1, attempts.length) },
      });

      // Stamp AFTER the accepted POST. A crash in between leaves the marker NULL,
      // which is exactly what the sweep re-drives; its replay no-ops on token-svc
      // and lands the stamp on the second pass.
      await this.settled(flowRunId, organizationId);

      await this.events.sendMessage('run.compute_charged', {
        flowRunId,
        organizationId,
        meterEventId: event.id,
        blocks,
        durationMs: String(durationMs),
        replayed: event.replayed,
      });

      return 'charged';
    } catch (err) {
      const detail = `run=${flowRunId} org=${organizationId}: ${err instanceof Error ? err.message : String(err)}`;
      const refusal = meterRefusalOf(err);
      if (refusal === null) {
        this.log.warn(`flow-compute charge failed (transient — sweep will retry) ${detail}`);
        return 'failed_transient';
      }
      await this.refused(flowRunId, organizationId, err, detail);
      return refusal === 'organization' ? 'refused_organization' : 'refused_run';
    }
  }

  /** The run keeps its empty marker, so it stays visible as not charged. */
  private async refused(flowRunId: string, organizationId: string, err: unknown, detail: string): Promise<void> {
    try {
      const [first, most] = REFUSED_WAIT_SECONDS;
      const [{ refusals, nextAttemptAt }] = await this.refusedRuns.query<RefusedFlowCompute[]>(
        `INSERT INTO "refused_flow_compute" AS r ("flowRunId", "organizationId", "refusals", "lastRefusal", "nextAttemptAt")
         VALUES ($1, $2, 1, $3, now() + $4 * interval '1 second')
         ON CONFLICT ("flowRunId") DO UPDATE SET "refusals" = r."refusals" + 1, "lastRefusal" = EXCLUDED."lastRefusal",
           "nextAttemptAt" = CASE WHEN r."refusals" + 1 < $6 THEN now() + LEAST($4 * 2 ^ r."refusals", $5) * interval '1 second' END
         RETURNING "refusals", "nextAttemptAt"`,
        [flowRunId, organizationId, cleanAndCut((err as Error).message, 500), first, most, MAX_REFUSALS],
      );
      if (nextAttemptAt) this.log.warn(`flow-compute charge refused by token-svc (${refusals} of ${MAX_REFUSALS}) ${detail}`);
      else this.log.error(`flow-compute charge refused by token-svc for the last time, the run stays uncharged ${detail}`);
    } catch (e) {
      this.log.error(`flow-compute charge refused by token-svc, and that could not be noted: ${(e as Error).message} ${detail}`);
    }
  }

  /** The sweep leaves the run alone from now on. */
  private async settled(flowRunId: string, organizationId: string): Promise<void> {
    await this.runWrite.update({ flowRunId, organizationId }, { computeChargedAt: new Date() });
    await this.refusedRuns.delete({ flowRunId, organizationId });
  }
}
