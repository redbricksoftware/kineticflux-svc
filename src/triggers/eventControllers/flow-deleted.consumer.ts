import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Trigger, TriggerKindENUM, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';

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
 *      already returns 410 via the `flow.deletedAt IS NULL` JOIN — but it
 *      keeps the durable row consistent with reality and makes the future
 *      restore-flow UX explicit (restore will re-enable rather than rely on
 *      the deletedAt unwind).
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
 */
@Injectable()
export class FlowDeletedTriggerConsumer {
  private readonly log = new Logger(FlowDeletedTriggerConsumer.name);

  constructor(
    @InjectRepository(Trigger) private readonly triggers: Repository<Trigger>,
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    private readonly events: KFEventEmitterV2,
  ) {}

  @OnEvent('flow.deleted')
  async onFlowDeleted(payload: FlowDeletedPayload): Promise<void> {
    if (!payload?.flowId || !payload?.organizationId) {
      this.log.warn({ event: 'flow.deleted', reason: 'payload missing flowId/organizationId — skipping trigger teardown' });
      return;
    }

    const affected = await this.triggersRead.find({
      where: { flowId: payload.flowId, organizationId: payload.organizationId, enabled: true },
    });

    if (affected.length === 0) {
      return;
    }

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
      const vendor = trigger.kind === TriggerKindENUM.WEBHOOK
        ? (trigger.config as unknown as WebhookTriggerConfig | undefined)?.vendor ?? 'generic'
        : 'n/a';
      const ingressPath = trigger.kind === TriggerKindENUM.WEBHOOK
        ? `/webhooks/${trigger.flowId}/${trigger.triggerId}`
        : null;

      this.log.log({
        event: 'trigger.disabled',
        reason: 'flow_deleted',
        trigger_id: trigger.triggerId,
        flow_id: trigger.flowId,
        org_id: trigger.organizationId,
        vendor,
        kind: trigger.kind,
        trigger_name: trigger.name,
        ingress_path: ingressPath,
        operator_note: vendor !== 'generic' && vendor !== 'n/a'
          ? `Manual revoke needed at vendor "${vendor}" — external subscriptions still point here.`
          : null,
      });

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
        this.log.warn({
          event: 'trigger.disabled.emit_failed',
          trigger_id: trigger.triggerId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}
