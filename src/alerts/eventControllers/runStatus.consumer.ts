import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { AlertKindENUM, AlertSeverityENUM, AlertSourceENUM, FlowRun, RunTriggerENUM } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import type { TriggerMessageStuckPayload } from '../../triggers/services/triggerPollScheduler.service.js';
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

  constructor(
    private readonly alerts: AlertService,
    @InjectRepository(FlowRun) private readonly runs: Repository<FlowRun>,
  ) {}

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
    // Whoever tests a template sees the result there, and nothing could resolve the alert: its flow never runs again (svc-1024-03).
    const { flowRunId, organizationId } = payload;
    if (flowRunId && (await this.runs.existsBy({ flowRunId, organizationId, triggeredBy: RunTriggerENUM.TEMPLATE_TEST }))) return;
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
   * Messages of a queue trigger (SQS, Pub/Sub) that keep coming back, because no
   * run can be created for them or because they cannot be removed. They stay in
   * the customer's queue, so without this nobody would hear of them.
   *
   * Not RUN_FAILED: the next good message would mark that as recovered. One alert
   * per flow and hour, the default window of the alert list; polls in between
   * merge into it.
   */
  @OnEvent('trigger.message_stuck')
  async onTriggerMessageStuck(payload: TriggerMessageStuckPayload): Promise<void> {
    await this.alerts.create({
      organizationId: payload.organizationId,
      kind: AlertKindENUM.DLQ_DEPTH,
      severity: AlertSeverityENUM.WARNING,
      title: `Messages stay in the ${payload.vendor} queue of a flow`,
      body: `${payload.reason} Message ${payload.sampleMessageId} was delivered ${payload.deliveries} times. It stays in the queue until this is fixed or the queue's own dead-letter or retention rule removes it.`,
      source: AlertSourceENUM.FLOW,
      sourceId: payload.flowId,
      impact: { count: payload.count, triggerId: payload.triggerId, sampleMessageId: payload.sampleMessageId },
      debounceMs: 60 * 60 * 1000,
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
