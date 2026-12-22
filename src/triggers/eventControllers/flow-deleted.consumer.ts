import { Injectable, Logger, Optional } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FlowRun, RUN_QUEUE_BY_TIER, RunStatusENUM, Trigger, TriggerKindENUM, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { TriggerPollScheduler } from '../services/triggerPollScheduler.service.js';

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

/**
 * Reacts to flow soft-deletes by tearing down the still-live trigger surface
 * for that flow.
 *
 * Two effects per affected trigger:
 *
 *   1. Set `enabled = false` so the durable trigger state reflects the
 *      delete. Today this is belt-and-suspenders — `WebhookIngressService`
 *      already returns 410 by detecting `flow.deletedDate` (N3) — but it
 *      keeps the durable row consistent with reality and makes the future
 *      restore-flow UX explicit (restore will re-enable rather than rely on
 *      the deletedDate unwind).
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
 * Queue-drain behaviour (Tier-2 follow-up §11.a):
 *
 *   After trigger teardown, every FlowRun for the deleted flow that is still
 *   in `waiting`, `delayed`, or `prioritized` state is removed from all three
 *   run-execution queues. Jobs currently `active` (i.e. already picked up by a
 *   worker) are left untouched — the deferred-cancellation watcher will close
 *   that gap additively.
 *
 *   The strategy is DB-first: query FlowRun rows by (flowId, status=QUEUED)
 *   on the read replica, then call `queue.remove(flowRunId)` across all three
 *   queues. This avoids loading all BullMQ job payloads into memory. By
 *   convention `jobId === flowRunId` (set in RunsEnqueueService.enqueueRun).
 *   Per-job remove() failures are caught and warned — one bad job must not
 *   block the rest.
 */
@Injectable()
export class FlowDeletedTriggerConsumer {
  private readonly log = new Logger(FlowDeletedTriggerConsumer.name);

  constructor(
    @InjectRepository(Trigger) private readonly triggers: Repository<Trigger>,
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    @InjectRepository(FlowRun, 'read') private readonly flowRunsRead: Repository<FlowRun>,
    @InjectQueue(RUN_QUEUE_BY_TIER.DEFAULT) private readonly defaultQueue: Queue,
    @InjectQueue(RUN_QUEUE_BY_TIER.HIGH) private readonly highQueue: Queue,
    @InjectQueue(RUN_QUEUE_BY_TIER.LOW) private readonly lowQueue: Queue,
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
        .set({ enabled: false })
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

    await this.drainQueuedRunsForFlow(payload.flowId, payload.organizationId);
  }

  /**
   * Removes all BullMQ jobs for the deleted flow that are still in a
   * drain-eligible state (waiting / delayed / prioritized). Active jobs are
   * intentionally skipped — those are already being executed by a worker.
   *
   * Queries the FlowRun read-replica for QUEUED rows, then removes by
   * flowRunId across all three run-priority queues. Per-job failures are
   * warned but do not abort the remaining removals.
   */
  private async drainQueuedRunsForFlow(flowId: string, organizationId: string): Promise<void> {
    const queuedRuns = await this.flowRunsRead.find({
      where: { flowId, organizationId, status: RunStatusENUM.QUEUED },
      select: {
        flowRunId: true,
      },
    });

    if (queuedRuns.length === 0) {
      return;
    }

    this.log.log('flow.deleted queue drain started', {
      flow_id: flowId,
      org_id: organizationId,
      queued_run_count: queuedRuns.length,
    });

    const queues = [this.defaultQueue, this.highQueue, this.lowQueue];

    for (const { flowRunId } of queuedRuns) {
      for (const queue of queues) {
        try {
          await queue.remove(flowRunId);
        } catch (err) {
          this.log.warn('flow.deleted queue drain remove failed', {
            flow_id: flowId,
            org_id: organizationId,
            flow_run_id: flowRunId,
            queue_name: queue.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    this.log.log('flow.deleted queue drain complete', {
      flow_id: flowId,
      org_id: organizationId,
      drained_run_count: queuedRuns.length,
    });
  }
}
