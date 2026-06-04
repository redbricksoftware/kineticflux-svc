import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM } from '@kineticflux/shared-dto';
import { AlertService } from '../services/alerts.service.js';

/**
 * Payload shape for the runner's terminal-status events. Matches what the
 * worker bridge will emit; only the fields we need are typed here.
 */
export interface RunTerminalEventPayload {
  organizationId: string;
  flowId: string;
  flowName?: string | null;
  flowRunId: string;
  errorType?: string | null;
  errorMessage?: string | null;
}

/**
 * Subscribes to terminal-status events on the global `KFEventEmitterV2` and
 * produces the corresponding `RUN_FAILED` / `RUN_RECOVERED` alerts via
 * `AlertService.create`.
 *
 * Per spec §4.5:
 *   - `run.failed` → RUN_FAILED, debounced per-flow (5min default merge).
 *   - `run.completed` → RUN_RECOVERED, only if a matching unresolved
 *     RUN_FAILED exists (the `recoversKind` short-circuit in AlertService
 *     handles the "no incident" case).
 *
 * Org-scoping: the payload carries organizationId; the consumer never trusts
 * caller-supplied IDs because there is no caller — this listens to internal
 * events only.
 */
@Injectable()
export class RunStatusAlertConsumer {
  private readonly log = new Logger(RunStatusAlertConsumer.name);

  constructor(private readonly alerts: AlertService) {}

  /**
   * `run.timed_out` must trip the same alert path as `run.failed`: a timed-out
   * run is an error condition that the on-call team should be notified about.
   * The `kind` is still RUN_FAILED so the existing debounce / recovery logic
   * works correctly — a subsequent `run.completed` will resolve it.
   */
  @OnEvent('run.timed_out')
  async onRunTimedOut(payload: RunTerminalEventPayload): Promise<void> {
    return this.onRunFailed(payload);
  }

  @OnEvent('run.failed')
  async onRunFailed(payload: RunTerminalEventPayload): Promise<void> {
    if (!payload?.organizationId || !payload?.flowId) {
      this.log.warn(`run.failed payload missing organizationId/flowId; skipping alert`);
      return;
    }
    const flowName = payload.flowName ?? payload.flowId;
    await this.alerts.create({
      organizationId: payload.organizationId,
      kind: AlertKindENUM.RUN_FAILED,
      severity: AlertSeverityENUM.ERROR,
      title: `Flow "${flowName}" failed`,
      body: payload.errorMessage ?? null,
      source: AlertSourceENUM.FLOW,
      sourceId: payload.flowId,
      impact: {
        runsAffected: 1,
        errorType: payload.errorType ?? 'UNKNOWN',
        latestRunId: payload.flowRunId,
      },
    });
  }

  /**
   * `run.completed` is fired for every successful terminal — the vast majority
   * are not recoveries. The recoversKind short-circuit in AlertService.create
   * ensures we only insert when there is a matching unresolved RUN_FAILED
   * (spec §11 Q4).
   */
  @OnEvent('run.completed')
  async onRunCompleted(payload: RunTerminalEventPayload): Promise<void> {
    if (!payload?.organizationId || !payload?.flowId) {
      this.log.warn(`run.completed payload missing organizationId/flowId; skipping`);
      return;
    }
    const flowName = payload.flowName ?? payload.flowId;
    await this.alerts.create({
      organizationId: payload.organizationId,
      kind: AlertKindENUM.RUN_RECOVERED,
      severity: AlertSeverityENUM.SUCCESS,
      title: `Flow "${flowName}" recovered`,
      source: AlertSourceENUM.FLOW,
      sourceId: payload.flowId,
      recoversKind: AlertKindENUM.RUN_FAILED,
      impact: { recoveredRunId: payload.flowRunId },
      forceNew: true,
      debounceMs: 0,
    });
  }
}
