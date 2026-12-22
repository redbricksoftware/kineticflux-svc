import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, RunStatusENUM, Trigger, TriggerDisabledReasonENUM, TriggerKindENUM, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import { RunsCancelService } from '../../runs/services/runsCancel.service.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { TriggerCrudService } from '../services/triggerCrud.service.js';
import { TriggerPollScheduler } from '../services/triggerPollScheduler.service.js';

/**
 * Payload shape for `flow.deleted` — must mirror `FlowService.deleteFlow`
 * (`svc/src/flows/services/flow.service.ts`). Re-declared locally rather than
 * imported to keep the flows ↔ triggers boundary one-way (triggers reacts to
 * flows; flows does not depend on triggers).
 */
export interface FlowDeletedPayload {
  flowId: string;
  organizationId: string;
  deletedByUserId: string;
  deletedAt: Date;
}

/** Payload of `flow.restored`, from PlatformFlowRestoreController. */
export interface FlowRestoredPayload {
  flowId: string;
  organizationId: string;
  restoredByUserId: string;
}

/**
 * Reacts to flow soft-deletes by tearing down the still-live trigger surface
 * for that flow, and to a restore by putting it back.
 *
 * Two effects per affected trigger:
 *
 *   1. Set `enabled = false` so the durable trigger state reflects the
 *      delete. Today this is belt-and-suspenders — `WebhookIngressService`
 *      already returns 410 by detecting `flow.deletedDate` (N3) — but it
 *      keeps the durable row consistent with reality. The reason FLOW_DELETED
 *      tells `onFlowRestored` which ones to switch on again.
 *
 *   2. Emit a structured audit log line that names the vendor + webhook URL
 *      path so an operator can manually revoke the matching subscription at
 *      the vendor (Slack Events, Stripe Endpoints, HubSpot Subscriptions, …).
 *      kineticflux does NOT programmatically subscribe to vendor webhooks
 *      today — users paste our URL into the vendor dashboard during setup —
 *      so revocation is necessarily a manual operator step. The audit line
 *      is the only thing that surfaces *which* URLs need to be revoked.
 *
 * Programmatic vendor unsubscribe is intentionally out of scope: it requires
 * persisting the vendor-side subscription id at create time, which today's
 * trigger schema does not. Tracked separately under §6.3 follow-ups.
 *
 * Tracker: `meta/todo_and_plans/TODO_TRACKER.md` §6.3.
 *
 * Runs that still wait are cancelled as a person would cancel them, which also
 * takes their job off the queue. The row has to change: the QUEUED sweep of
 * RunsReconcilerService puts back the job of every row that stays QUEUED. A run
 * that a worker has started goes on, unless it started after we read it here.
 */
@Injectable()
export class FlowDeletedTriggerConsumer {
  private readonly log = new Logger(FlowDeletedTriggerConsumer.name);

  constructor(
    @InjectRepository(Trigger) private readonly triggers: Repository<Trigger>,
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    // The writer: a run that the replica does not have yet would run.
    @InjectRepository(FlowRun) private readonly runs: Repository<FlowRun>,
    private readonly runsCancel: RunsCancelService,
    private readonly crud: TriggerCrudService,
    private readonly events: KFEventEmitterV2,
    // W14: inject the poll scheduler so POLLING triggers can be unscheduled
    // when their flow is deleted.  Optional so tests and non-scheduler
    // deployments don't require it.
    @Optional() private readonly pollScheduler: TriggerPollScheduler | null = null,
  ) {}

  @OnEvent('flow.deleted')
  async onFlowDeleted(payload: FlowDeletedPayload): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) {
      this.log.warn('flow.deleted payload missing flowId/organizationId — skipping trigger teardown', { event: 'flow.deleted' });
      return;
    }

    const affected = await this.triggersRead.find({
      where: { flowId: payload.flowId, organizationId: payload.organizationId, enabled: true },
    });

    if (affected.length > 0) {
      await this.triggers
        .createQueryBuilder()
        .update(Trigger)
        .set({ enabled: false, disabledReason: TriggerDisabledReasonENUM.FLOW_DELETED })
        .where('flowId = :flowId AND organizationId = :orgId AND enabled = true', {
          flowId: payload.flowId,
          orgId: payload.organizationId,
        })
        .execute();

      for (const trigger of affected) {
        const vendor = trigger.kind === TriggerKindENUM.WEBHOOK ? ((trigger.config as unknown as WebhookTriggerConfig | undefined)?.vendor ?? 'generic') : 'n/a';
        const ingressPath = trigger.kind === TriggerKindENUM.WEBHOOK ? `/webhooks/${trigger.flowId}/${trigger.triggerId}` : null;

        this.log.log('trigger.disabled (flow_deleted)', {
          event: 'trigger.disabled',
          reason: 'flow_deleted',
          trigger_id: trigger.triggerId,
          flow_id: trigger.flowId,
          org_id: trigger.organizationId,
          vendor,
          kind: trigger.kind,
          trigger_name: trigger.name,
          ingress_path: ingressPath,
          operator_note: vendor !== 'generic' && vendor !== 'n/a' ? `Manual revoke needed at vendor "${vendor}" — external subscriptions still point here.` : null,
        });

        // W14: unschedule BullMQ repeatable job for POLLING triggers so the
        // job does not continue firing after the flow is deleted.  Failure is
        // non-fatal (the poll executor also re-loads the trigger on each fire
        // and will skip disabled/missing rows), but we should clean up eagerly.
        if (trigger.kind === TriggerKindENUM.POLLING && this.pollScheduler) {
          await this.pollScheduler.unscheduleTrigger(trigger.triggerId).catch((err: unknown) => {
            this.log.warn('Failed to unschedule poll job for deleted flow trigger', {
              trigger_id: trigger.triggerId,
              flow_id: trigger.flowId,
              org_id: trigger.organizationId,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }

        try {
          await this.events.sendMessage('trigger.disabled', {
            triggerId: trigger.triggerId,
            flowId: trigger.flowId,
            organizationId: trigger.organizationId,
            reason: 'flow_deleted',
            vendor,
            kind: trigger.kind,
            ingressPath,
          });
        } catch (err) {
          this.log.warn('trigger.disabled emit failed', {
            event: 'trigger.disabled.emit_failed',
            trigger_id: trigger.triggerId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    await this.cancelWaitingRuns(payload.flowId, payload.organizationId);
  }

  /** Switches on again what the deletion switched off, and nothing that was off before it. */
  @OnEvent('flow.restored')
  async onFlowRestored({ flowId, organizationId, restoredByUserId }: FlowRestoredPayload): Promise<void> {
    // The writer: the replica may not have the deletion yet.
    const rows = await this.triggers.find({ where: { flowId, organizationId, enabled: false, disabledReason: TriggerDisabledReasonENUM.FLOW_DELETED } });
    for (const row of rows) {
      try {
        await this.crud.resume(row, restoredByUserId);
      } catch (err) {
        this.log.error('Could not switch a trigger of a restored flow on again', {
          trigger_id: row.triggerId,
          flow_id: flowId,
          org_id: organizationId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private async cancelWaitingRuns(flowId: string, organizationId: string): Promise<void> {
    const waiting = await this.runs.find({ where: { flowId, organizationId, status: RunStatusENUM.QUEUED }, select: { flowRunId: true } });
    if (waiting.length === 0) return;

    let cancelled = 0;
    for (const { flowRunId } of waiting) {
      try {
        await this.runsCancel.cancel(organizationId, flowRunId);
        cancelled++;
      } catch (err) {
        this.log.warn('Could not cancel a waiting run of a deleted flow', {
          flow_id: flowId,
          org_id: organizationId,
          flow_run_id: flowRunId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    this.log.log('Cancelled the waiting runs of a deleted flow', { flow_id: flowId, org_id: organizationId, waiting: waiting.length, cancelled });
  }
}
