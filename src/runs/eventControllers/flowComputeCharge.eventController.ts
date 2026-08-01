import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { FlowComputeChargeService } from '../services/flowComputeCharge.service.js';

/**
 * Minimal view of a terminal-run event payload.
 *
 * Seven writers emit these four events and TWO payload shapes exist between
 * them; `organizationId` + `flowRunId` are the only fields both carry, and
 * duration is on neither. Everything else is re-queried from the FlowRun row,
 * so this listener reads nothing it cannot rely on.
 */
interface TerminalRunEventPayload {
  organizationId?: string;
  flowRunId?: string;
}

/**
 * Charges flow-run compute at the terminal-status convergence point — the only
 * place all seven terminal writers meet.
 *
 * Handlers return `void`, not a promise: the bus is a synchronous EventEmitter2,
 * so anything awaited here would put a token-svc round-trip on the emitting
 * request's critical path. The charge is fired to the side and its durability
 * comes from FlowComputeSweepSchedule, not from this call succeeding.
 */
@Injectable()
export class FlowComputeChargeEventController {
  private readonly log = new Logger(FlowComputeChargeEventController.name);

  constructor(private readonly charges: FlowComputeChargeService) {}

  @OnEvent('run.completed')
  onRunCompleted(payload: TerminalRunEventPayload): void {
    this.charge('run.completed', payload);
  }

  @OnEvent('run.failed')
  onRunFailed(payload: TerminalRunEventPayload): void {
    this.charge('run.failed', payload);
  }

  @OnEvent('run.timed_out')
  onRunTimedOut(payload: TerminalRunEventPayload): void {
    this.charge('run.timed_out', payload);
  }

  @OnEvent('run.cancelled')
  onRunCancelled(payload: TerminalRunEventPayload): void {
    this.charge('run.cancelled', payload);
  }

  private charge(eventName: string, payload: TerminalRunEventPayload): void {
    const organizationId = payload?.organizationId;
    const flowRunId = payload?.flowRunId;
    if (!organizationId || !flowRunId) {
      // The sweep still picks the run up; this is a payload defect worth seeing.
      this.log.warn(`${eventName} payload missing organizationId/flowRunId — leaving the compute charge to the sweep`);
      return;
    }
    void this.charges.chargeForRun(flowRunId, organizationId).catch((err: unknown) => {
      this.log.error(`${eventName} compute charge threw unexpectedly run=${flowRunId} org=${organizationId}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}
