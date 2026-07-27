import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { DiagnosisEligibilityService } from '../services/diagnosisEligibility.service.js';
import { DiagnosisJobService } from '../services/diagnosisJob.service.js';

/**
 * Terminal run-failure event payload. Two producers emit these with different
 * shapes — the terminal-status bridge (internalRunTerminal.controller:
 * `{ organizationId, flowId, flowName, flowRunId, errorType, errorMessage }`) and
 * the reconciler / agent runtime (`{ flowRunId, flowId, organizationId, status,
 * actorUserId }`). We rely ONLY on `organizationId` + `flowRunId` (present in
 * both) and load everything else from the run row inside the eligibility service.
 */
export interface RunTerminalDiagnosisPayload {
  organizationId?: string | null;
  flowRunId?: string | null;
  [k: string]: unknown;
}

/**
 * AUTODIAG task 3 — subscribes to terminal run-failure events and drives the
 * eligibility trigger. On an eligible run it runs the (task-4) diagnosis job to
 * completion, then hands back the concurrency slot + budget hold that eligibility
 * took on the job's behalf. NEVER throws into the event bus: the whole handler is
 * wrapped in try/catch and every skip is logged at debug.
 */
@Injectable()
export class RunFailureDiagnosisConsumer {
  private readonly log = new Logger(RunFailureDiagnosisConsumer.name);

  constructor(
    private readonly eligibility: DiagnosisEligibilityService,
    private readonly job: DiagnosisJobService,
  ) {}

  @OnEvent('run.failed')
  async onRunFailed(payload: RunTerminalDiagnosisPayload): Promise<void> {
    return this.handle(payload);
  }

  // A timed-out run is a failure for diagnosis purposes — same path as run.failed.
  @OnEvent('run.timed_out')
  async onRunTimedOut(payload: RunTerminalDiagnosisPayload): Promise<void> {
    return this.handle(payload);
  }

  private async handle(payload: RunTerminalDiagnosisPayload): Promise<void> {
    try {
      const organizationId = payload?.organizationId;
      const flowRunId = payload?.flowRunId;
      if (!organizationId || !flowRunId) {
        this.log.warn('run-failure diagnosis: payload missing organizationId/flowRunId; skipping');
        return;
      }

      const result = await this.eligibility.evaluateAndCreate({ organizationId, flowRunId });
      if ('skipped' in result) {
        this.log.debug(`run-failure diagnosis skipped for run=${flowRunId} org=${organizationId}: ${result.skipped}`);
        return;
      }

      // SVC-DIAG-5: AWAIT the job rather than detaching it. `handle` is already
      // detached from the bus — KFEventEmitterV2.emit is a synchronous
      // EventEmitter2.emit that never awaits its handlers — so awaiting here blocks
      // nothing, and it is what makes the eligibility service's concurrency slot
      // mean anything: the slot must stay held for the LLM call's real duration, not
      // be given back the instant the job is dispatched. The previous `void … .catch`
      // released nothing and let N bursty failures run N concurrent 120s calls.
      try {
        // R4 item 3: hand the job the holds eligibility took on its behalf so
        // its usage POST can net the charge against them inside token-svc's own
        // transaction. The `finally` below still releases unconditionally —
        // release is idempotent and answers `noop` for a hold the usage post
        // already consumed, so the two cannot double-free.
        await this.job.run(result.created, {
          budgetReservationId: result.lease.budgetReservationId,
          creditReservationId: result.lease.creditReservationId,
        });
      } catch (err) {
        this.log.error(`diagnosis job dispatch failed for diagnosis=${result.created.diagnosisId} run=${flowRunId}`, err instanceof Error ? err.stack : String(err));
      } finally {
        // The concurrency slot + budget hold belong to this diagnosis until the job
        // settles, however it settles. releaseLease never throws.
        await this.eligibility.releaseLease(organizationId, result.lease);
      }
    } catch (err) {
      // Never throw into the event bus — a consumer exception would surface as an
      // unhandled emitter rejection and could disrupt other listeners.
      this.log.error('run-failure diagnosis handler failed', err instanceof Error ? err.stack : String(err));
    }
  }
}
