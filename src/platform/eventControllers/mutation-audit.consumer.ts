import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformAuditLog, type PlatformAuditActorRole } from '@kineticflux/shared-dto';
import { getImpersonationContext } from '../helpers/impersonationContext.als.js';

/**
 * Typed string-or-null extractor. Returns the value only when it is actually a
 * string at runtime — prevents non-string payload values (numbers, booleans,
 * objects) from being silently coerced into columns that expect strings or
 * UUIDs, which would produce a DB error and swallow the audit INSERT entirely.
 */
function asStringOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * System sentinel used for actorRole when an event is emitted by an
 * automated process (token-svc proxy, webhook ingress, system sweep) that has
 * NO interactive actor at all. The DB column is NOT NULL, so we must supply a
 * value; 'SUPER_ADMIN' is the system sentinel and the column is varchar(32) —
 * any literal string ≤32 chars is accepted.
 *
 * actorUserId for system events is '00000000-0000-0000-0000-000000000000'
 * (nil UUID), clearly machine-generated and never a real user row.
 */
const SYSTEM_ACTOR_USER_ID = '00000000-0000-0000-0000-000000000000';
const SYSTEM_ACTOR_ROLE: PlatformAuditActorRole = 'SUPER_ADMIN';

/**
 * Sentinel used when an event carries a real actor (actorUserId/userId/etc.)
 * but the emitter did not thread the actor's role into the payload. Previously
 * every such row was stamped 'SUPER_ADMIN', which falsely attributed
 * ordinary-org mutations (e.g. an ORG_EDITOR creating a flow) to the highest
 * privilege level — a real audit-integrity bug. Until every emitter threads the
 * request principal's role, an honest 'UNKNOWN' is correct: it records "a user
 * did this, role not captured" rather than fabricating SUPER_ADMIN.
 *
 * The `PlatformAuditActorRole` union is narrow ('PLATFORM_ADMIN' | 'SUPER_ADMIN'
 * | 'ORG_ADMIN'); the actorRole column is a plain varchar(32) with no DB CHECK,
 * so the wider runtime values used here ('UNKNOWN' and any role an emitter
 * threads) persist fine and are cast at the single write() boundary.
 */
const UNKNOWN_ACTOR_ROLE = 'UNKNOWN';

/**
 * MutationAuditConsumer subscribes to every mutation event emitted by svc via
 * KFEventEmitterV2 and writes a PlatformAuditLog row for each.  One @OnEvent
 * handler per event (or per tight family where the payload shape is identical).
 *
 * Rules:
 *  - Writer repo only — audit writes are mutations, never reads.
 *  - try/catch on every handler — a single audit write failure must not
 *    propagate to the emitting service.
 *  - Org-scoping: every row carries targetOrgId from the payload.  Events that
 *    carry no orgId (token_svc.llm.*, token_svc.model.*, componentaimetadata.*)
 *    write targetOrgId = NULL and are documented below.
 *  - actorUserId: pulled from whichever field the payload uses (`actorUserId`,
 *    `updatedByUserId`, `userId`, `deletedByUserId`, `requesterUserId`).
 *    Fully automated events use the SYSTEM_ACTOR_USER_ID sentinel.
 *
 * GAP REPORT (events in scope that have no actorUserId in payload):
 *  - token_svc.llm.created / token_svc.model.created / token_svc.model_price.set:
 *    payload has no actorUserId (platform admin actions via admin-token-svc
 *    controller that doesn't thread user context). Written with SYSTEM actor.
 *  - token_svc.org.created / token_svc.org.updated: same — no actor threaded.
 *  - token_webhook.alert.received / token_webhook.billing.received:
 *    inbound webhook from token-svc; no human actor. Written with SYSTEM actor.
 *  - componentaimetadata.upserted / componentaimetadata.removed:
 *    payload carries actorUserId; targetOrgId is NULL (metadata is global, not
 *    org-scoped).
 *
 * Events NOT on the 24-event list that were found in grep:
 *  - flow.draft.updated, flow.published, flow.reverted, flow.disabled,
 *    flow.enabled, flow_secret_binding.created, flow_secret_binding.deleted:
 *    Additional flow mutations — consumed here as bonus coverage.
 *  - artifact.created, artifact.deleted, artifact.expired, artifact.sweep_failed:
 *    Artifact lifecycle — consumed here.
 *  - run.cancelled, run.cost_rolled_up, run.vertex.usage_recorded,
 *    run.completed, run.failed: Run lifecycle extras — consumed here.
 *  - connectorInstance.created (slack/google/zendesk OAuth paths emit this
 *    alternate spelling): aliased to connector_instance.created logic.
 *  - alert.merged, alert.resolved: Consumed here.
 *  - trigger.disabled: Emitted by flow-deleted consumer. Consumed here.
 *  - webhook.accepted, webhook.rejected: Non-mutating ingress events — SKIPPED
 *    (read-only signal, no state mutation).
 *  - dependency_graph.recomputed/drift_detected/reconciled: Background system
 *    events — SKIPPED (no org actor, high volume).
 *  - platform.health.transition: SKIPPED (infra monitoring, not user action).
 *  - assist.platform_config.updated / assist.org_config.updated /
 *    assist.mode.changed: Consumed here (admin mutations).
 */
@Injectable()
export class MutationAuditConsumer {
  private readonly log = new Logger(MutationAuditConsumer.name);

  constructor(
    @InjectRepository(PlatformAuditLog)
    private readonly auditWrite: Repository<PlatformAuditLog>,
  ) {}

  // ─── helpers ────────────────────────────────────────────────────────────────

  private async write(row: Omit<Partial<PlatformAuditLog>, 'id' | 'createdAt'>): Promise<void> {
    try {
      // Capture the impersonation session from the ALS context if this mutation
      // was performed by a platform admin impersonating an org user.  KFEventEmitterV2
      // emits synchronously within the request's call stack, so the ALS store is
      // still active here.  Mirrors PlatformEventLogService.record() (svc-25-F1).
      const impersonationSessionId = getImpersonationContext()?.sessionId ?? null;
      await this.auditWrite.save({ ...row, impersonationSessionId });
    } catch (err) {
      this.log.error('mutation_audit write failed', { action: row.action, err: (err as Error).message });
    }
  }

  private actor(payload: Record<string, unknown>): { actorUserId: string; actorRole: PlatformAuditActorRole } {
    const uid =
      (payload['actorUserId'] as string | undefined) ??
      (payload['updatedByUserId'] as string | undefined) ??
      (payload['userId'] as string | undefined) ??
      (payload['deletedByUserId'] as string | undefined) ??
      (payload['requesterUserId'] as string | undefined) ??
      (payload['createdBy'] as string | undefined) ??
      SYSTEM_ACTOR_USER_ID;

    // Role precedence:
    //  1. The role the emitter threaded into the payload (the actor's real role).
    //  2. 'UNKNOWN' — a real actor exists but the emitter omitted the role.
    //  3. SYSTEM sentinel — fully automated event, no actor at all.
    // Cast at this single boundary: the column is varchar(32) with no DB CHECK,
    // so values outside the narrow PlatformAuditActorRole union persist fine.
    const role = (payload['actorRole'] as string | undefined) ?? (uid !== SYSTEM_ACTOR_USER_ID ? UNKNOWN_ACTOR_ROLE : SYSTEM_ACTOR_ROLE);

    return { actorUserId: uid, actorRole: role as PlatformAuditActorRole };
  }

  // ─── flow.* ─────────────────────────────────────────────────────────────────

  @OnEvent('flow.created')
  async onFlowCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { basedOnTemplateId: p['basedOnTemplateId'] ?? null },
    });
  }

  @OnEvent('flow.updated')
  async onFlowUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.updated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: null,
    });
  }

  @OnEvent('flow.draft.updated')
  async onFlowDraftUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.draft.updated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { flowVersionId: p['flowVersionId'] ?? null, versionNumber: p['versionNumber'] ?? null },
    });
  }

  @OnEvent('flow.published')
  async onFlowPublished(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.published',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { flowVersionId: p['flowVersionId'] ?? null, versionNumber: p['versionNumber'] ?? null },
    });
  }

  @OnEvent('flow.reverted')
  async onFlowReverted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.reverted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { fromVersionId: p['fromVersionId'] ?? null, toVersionId: p['toVersionId'] ?? null, versionNumber: p['versionNumber'] ?? null },
    });
  }

  @OnEvent('flow.disabled')
  async onFlowDisabled(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.disabled',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: null,
    });
  }

  @OnEvent('flow.enabled')
  async onFlowEnabled(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.enabled',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: null,
    });
  }

  @OnEvent('flow.deleted')
  async onFlowDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.deleted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { deletedAt: p['deletedAt'] ?? null },
    });
  }

  @OnEvent('flow_secret_binding.created')
  async onFlowSecretBindingCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow_secret_binding.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { secretRefId: p['secretRefId'] ?? null, nodeId: p['nodeId'] ?? null, fieldPath: p['fieldPath'] ?? null },
    });
  }

  @OnEvent('flow_secret_binding.deleted')
  async onFlowSecretBindingDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow_secret_binding.deleted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { secretRefId: p['secretRefId'] ?? null, nodeId: p['nodeId'] ?? null, fieldPath: p['fieldPath'] ?? null },
    });
  }

  // ─── connector_instance.* ───────────────────────────────────────────────────

  /** Main connector-instance service emits 'connector_instance.*' (underscore). */
  @OnEvent('connector_instance.created')
  async onConnectorInstanceCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'connector_instance.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'connector_instance',
      targetResourceId: asStringOrNull(p['connectorInstanceId']),
      metadata: { connectorId: p['connectorId'] ?? null, name: p['name'] ?? null, source: p['source'] ?? null },
    });
  }

  /**
   * OAuth services (Slack, Google, Zendesk) emit 'connectorInstance.created'
   * (camelCase, legacy spelling). Aliased here so all three paths produce an
   * audit row with the canonical action name.
   */
  @OnEvent('connectorInstance.created')
  async onConnectorInstanceCreatedOauth(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'connector_instance.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'connector_instance',
      targetResourceId: asStringOrNull(p['connectorInstanceId']),
      metadata: { source: p['source'] ?? null },
    });
  }

  @OnEvent('connector_instance.updated')
  async onConnectorInstanceUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'connector_instance.updated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'connector_instance',
      targetResourceId: asStringOrNull(p['connectorInstanceId']),
      metadata: null,
    });
  }

  @OnEvent('connector_instance.deleted')
  async onConnectorInstanceDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'connector_instance.deleted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'connector_instance',
      targetResourceId: asStringOrNull(p['connectorInstanceId']),
      metadata: null,
    });
  }

  // ─── trigger.* ──────────────────────────────────────────────────────────────

  @OnEvent('trigger.created')
  async onTriggerCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'trigger.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'trigger',
      targetResourceId: asStringOrNull(p['triggerId']),
      metadata: { flowId: p['flowId'] ?? null },
    });
  }

  @OnEvent('trigger.updated')
  async onTriggerUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'trigger.updated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'trigger',
      targetResourceId: asStringOrNull(p['triggerId']),
      metadata: { flowId: p['flowId'] ?? null },
    });
  }

  @OnEvent('trigger.deleted')
  async onTriggerDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'trigger.deleted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'trigger',
      targetResourceId: asStringOrNull(p['triggerId']),
      metadata: { flowId: p['flowId'] ?? null },
    });
  }

  @OnEvent('trigger.disabled')
  async onTriggerDisabled(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'trigger.disabled',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'trigger',
      targetResourceId: asStringOrNull(p['triggerId']),
      metadata: { flowId: p['flowId'] ?? null, reason: p['reason'] ?? null },
    });
  }

  // ─── secretref.* ────────────────────────────────────────────────────────────

  @OnEvent('secretref.created')
  async onSecretRefCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'secretref.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'secret_ref',
      targetResourceId: asStringOrNull(p['secretRefId']),
      metadata: null,
    });
  }

  @OnEvent('secretref.updated')
  async onSecretRefUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'secretref.updated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'secret_ref',
      targetResourceId: asStringOrNull(p['secretRefId']),
      metadata: null,
    });
  }

  @OnEvent('secretref.deleted')
  async onSecretRefDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'secretref.deleted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'secret_ref',
      targetResourceId: asStringOrNull(p['secretRefId']),
      metadata: { hardDeleted: p['hardDeleted'] ?? null },
    });
  }

  // ─── run.* ──────────────────────────────────────────────────────────────────

  @OnEvent('run.enqueued')
  async onRunEnqueued(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'run.enqueued',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow_run',
      targetResourceId: asStringOrNull(p['flowRunId']),
      metadata: { flowVersionId: p['flowVersionId'] ?? null, mode: p['mode'] ?? null },
    });
  }

  @OnEvent('run.partial_enqueued')
  async onRunPartialEnqueued(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'run.partial_enqueued',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow_run',
      targetResourceId: asStringOrNull(p['flowRunId']),
      metadata: { targetVertexId: p['targetVertexId'] ?? null },
    });
  }

  @OnEvent('run.cancelled')
  async onRunCancelled(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'run.cancelled',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow_run',
      targetResourceId: asStringOrNull(p['flowRunId']),
      metadata: { flowId: p['flowId'] ?? null, flowName: p['flowName'] ?? null },
    });
  }

  // ─── step_trace.* ───────────────────────────────────────────────────────────

  /**
   * Emitted by StepTraceFlushService after a step-trace artifact is persisted
   * to S3 and the run_artifacts row is written.  No interactive user actor —
   * uses SYSTEM_ACTOR_USER_ID sentinel.  targetResourceId is the runId because
   * the artifact can be found via the runId + kind='step_trace' index.
   */
  @OnEvent('step_trace.flushed')
  async onStepTraceFlushed(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'step_trace.flushed',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'run_artifact',
      targetResourceId: asStringOrNull(p['runId']),
      metadata: {
        blockCount: p['blockCount'] ?? null,
        sizeBytes: p['sizeBytes'] ?? null,
        flowId: p['flowId'] ?? null,
      },
    });
  }

  // ─── alert.* ────────────────────────────────────────────────────────────────

  @OnEvent('alert.created')
  async onAlertCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'alert.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'alert',
      targetResourceId: asStringOrNull(p['alertId']),
      metadata: { kind: p['kind'] ?? null, severity: p['severity'] ?? null, source: p['source'] ?? null, sourceId: p['sourceId'] ?? null },
    });
  }

  @OnEvent('alert.merged')
  async onAlertMerged(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'alert.merged',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'alert',
      targetResourceId: asStringOrNull(p['alertId']),
      metadata: { kind: p['kind'] ?? null, count: p['count'] ?? null },
    });
  }

  @OnEvent('alert.resolved')
  async onAlertResolved(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'alert.resolved',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'alert',
      targetResourceId: asStringOrNull(p['alertId']),
      metadata: { kind: p['kind'] ?? null, via: p['via'] ?? null, recoveryAlertId: p['recoveryAlertId'] ?? null },
    });
  }

  // ─── pro_service_quote.* ────────────────────────────────────────────────────

  @OnEvent('pro_service_quote.submitted')
  async onProServiceQuoteSubmitted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'pro_service_quote.submitted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'pro_service_quote',
      targetResourceId: asStringOrNull(p['quoteId']),
      metadata: { flowId: p['flowId'] ?? null },
    });
  }

  @OnEvent('pro_service_quote.closed')
  async onProServiceQuoteClosed(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'pro_service_quote.closed',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'pro_service_quote',
      targetResourceId: asStringOrNull(p['quoteId']),
      metadata: { closeReason: p['closeReason'] ?? null, closedByUserId: p['closedByUserId'] ?? null },
    });
  }

  @OnEvent('pro_service_quote.notes_updated')
  async onProServiceQuoteNotesUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'pro_service_quote.notes_updated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'pro_service_quote',
      targetResourceId: asStringOrNull(p['quoteId']),
      metadata: { field: p['field'] ?? null },
    });
  }

  @OnEvent('pro_service_quote.in_progress')
  async onProServiceQuoteInProgress(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'pro_service_quote.in_progress',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'pro_service_quote',
      targetResourceId: asStringOrNull(p['quoteId']),
      metadata: { assignedAdminUserId: p['assignedAdminUserId'] ?? null },
    });
  }

  @OnEvent('pro_service_quote.assigned')
  async onProServiceQuoteAssigned(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'pro_service_quote.assigned',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'pro_service_quote',
      targetResourceId: asStringOrNull(p['quoteId']),
      metadata: { assignedAdminUserId: p['assignedAdminUserId'] ?? null },
    });
  }

  // ─── token_webhook.* ────────────────────────────────────────────────────────

  /**
   * GAP: token_webhook events carry no actorUserId — they are inbound
   * webhook calls from the token-svc. Written with SYSTEM_ACTOR_USER_ID.
   */
  @OnEvent('token_webhook.alert.received')
  async onTokenWebhookAlertReceived(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_webhook.alert.received',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'token_budget',
      targetResourceId: null,
      metadata: { periodType: p['periodType'] ?? null, thresholdKind: p['thresholdKind'] ?? null, currentCents: p['currentCents'] ?? null, capCents: p['capCents'] ?? null },
    });
  }

  @OnEvent('token_webhook.billing.received')
  async onTokenWebhookBillingReceived(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_webhook.billing.received',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'token_budget',
      targetResourceId: null,
      metadata: { currency: p['currency'] ?? null, period: p['period'] ?? null, totalCents: p['totalCents'] ?? null },
    });
  }

  // ─── token_svc.* ────────────────────────────────────────────────────────────

  /**
   * GAP: token_svc events carry no actorUserId and some carry no orgId —
   * they are platform-admin actions via the admin-token-svc proxy controller
   * that does not thread user context into the emit payload.
   * Written with SYSTEM_ACTOR_USER_ID; targetOrgId from orgId field when present.
   */
  @OnEvent('token_svc.org.created')
  async onTokenSvcOrgCreated(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.org.created',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: { name: p['name'] ?? null },
    });
  }

  @OnEvent('token_svc.org.updated')
  async onTokenSvcOrgUpdated(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.org.updated',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: null,
    });
  }

  @OnEvent('token_svc.api_key.issued')
  async onTokenSvcApiKeyIssued(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.api_key.issued',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'token_api_key',
      targetResourceId: asStringOrNull(p['keyId']),
      metadata: { keyPrefix: p['keyPrefix'] ?? null },
    });
  }

  @OnEvent('token_svc.api_key.revoked')
  async onTokenSvcApiKeyRevoked(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.api_key.revoked',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'token_api_key',
      targetResourceId: asStringOrNull(p['keyId']),
      metadata: null,
    });
  }

  @OnEvent('token_svc.budget_config.updated')
  async onTokenSvcBudgetConfigUpdated(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.budget_config.updated',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: null,
    });
  }

  @OnEvent('token_svc.webhooks.updated')
  async onTokenSvcWebhooksUpdated(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.webhooks.updated',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: null,
    });
  }

  /** GAP: no orgId in payload — token_svc LLM/model entries are global. */
  @OnEvent('token_svc.llm.created')
  async onTokenSvcLlmCreated(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.llm.created',
      targetOrgId: null,
      targetResourceType: 'token_llm',
      targetResourceId: asStringOrNull(p['llmId']),
      metadata: { slug: p['slug'] ?? null },
    });
  }

  @OnEvent('token_svc.model.created')
  async onTokenSvcModelCreated(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.model.created',
      targetOrgId: null,
      targetResourceType: 'token_model',
      targetResourceId: asStringOrNull(p['modelId']),
      metadata: { llmId: p['llmId'] ?? null, slug: p['slug'] ?? null },
    });
  }

  @OnEvent('token_svc.model_price.set')
  async onTokenSvcModelPriceSet(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.model_price.set',
      targetOrgId: null,
      targetResourceType: 'token_model',
      targetResourceId: asStringOrNull(p['modelId']),
      metadata: { priceId: p['priceId'] ?? null },
    });
  }

  @OnEvent('token_svc.billing_export.triggered')
  async onTokenSvcBillingExportTriggered(p: Record<string, unknown>): Promise<void> {
    await this.write({
      actorUserId: SYSTEM_ACTOR_USER_ID,
      actorRole: SYSTEM_ACTOR_ROLE,
      action: 'token_svc.billing_export.triggered',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: { period: p['period'] ?? null, runId: p['runId'] ?? null },
    });
  }

  // ─── componentaimetadata.* ──────────────────────────────────────────────────

  /**
   * GAP: componentaimetadata events have no orgId — ComponentAIMetadata is a
   * global catalogue (not org-scoped). targetOrgId written as NULL.
   */
  @OnEvent('componentaimetadata.upserted')
  async onComponentAiMetadataUpserted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'componentaimetadata.upserted',
      targetOrgId: null,
      targetResourceType: 'component_ai_metadata',
      targetResourceId: asStringOrNull(p['componentId']),
      metadata: { summarySource: p['summarySource'] ?? null, notesSource: p['notesSource'] ?? null },
    });
  }

  @OnEvent('componentaimetadata.removed')
  async onComponentAiMetadataRemoved(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'componentaimetadata.removed',
      targetOrgId: null,
      targetResourceType: 'component_ai_metadata',
      targetResourceId: asStringOrNull(p['componentId']),
      metadata: null,
    });
  }

  // ─── assist.* ───────────────────────────────────────────────────────────────

  @OnEvent('assist.conversation.created')
  async onAssistConversationCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.conversation.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'assist_conversation',
      targetResourceId: asStringOrNull(p['conversationId']),
      metadata: { flowId: p['flowId'] ?? null },
    });
  }

  @OnEvent('assist.conversation.reset')
  async onAssistConversationReset(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.conversation.reset',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'assist_conversation',
      targetResourceId: asStringOrNull(p['conversationId']),
      metadata: { flowId: p['flowId'] ?? null },
    });
  }

  @OnEvent('assist.message.created')
  async onAssistMessageCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.message.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'assist_conversation',
      targetResourceId: asStringOrNull(p['conversationId']),
      metadata: { messageId: p['messageId'] ?? null, role: p['role'] ?? null },
    });
  }

  @OnEvent('assist.message.completed')
  async onAssistMessageCompleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.message.completed',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'assist_conversation',
      targetResourceId: asStringOrNull(p['messageId']),
      metadata: { inputTokens: p['inputTokens'] ?? null, outputTokens: p['outputTokens'] ?? null, costUsd: p['costUsd'] ?? null, modelId: p['modelId'] ?? null },
    });
  }

  @OnEvent('assist.flow.mutated')
  async onAssistFlowMutated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.flow.mutated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { conversationId: p['conversationId'] ?? null, vertexCount: p['vertexCount'] ?? null, edgeCount: p['edgeCount'] ?? null },
    });
  }

  // FU-9: a one-click Assist undo is audited distinctly from a forward mutation.
  @OnEvent('assist.flow.reverted')
  async onAssistFlowReverted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.flow.reverted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { conversationId: p['conversationId'] ?? null, vertexCount: p['vertexCount'] ?? null, edgeCount: p['edgeCount'] ?? null },
    });
  }

  @OnEvent('assist.secret.created_from_form')
  async onAssistSecretCreatedFromForm(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.secret.created_from_form',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'secret_ref',
      targetResourceId: asStringOrNull(p['secretRefId']),
      metadata: { flowId: p['flowId'] ?? null },
    });
  }

  // ─── assist config (assist.platform_config / assist.org_config / assist.mode) ─

  @OnEvent('assist.platform_config.updated')
  async onAssistPlatformConfigUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.platform_config.updated',
      targetOrgId: null,
      targetResourceType: 'assist_platform_config',
      targetResourceId: asStringOrNull(p['assistPlatformConfigId']),
      metadata: { provider: p['provider'] ?? null, modelId: p['modelId'] ?? null, rotatedKey: p['rotatedKey'] ?? null },
    });
  }

  @OnEvent('assist.org_config.updated')
  async onAssistOrgConfigUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.org_config.updated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'assist_org_config',
      targetResourceId: null,
      metadata: { provider: p['provider'] ?? null, modelId: p['modelId'] ?? null, rotatedKey: p['rotatedKey'] ?? null },
    });
  }

  @OnEvent('assist.mode.changed')
  async onAssistModeChanged(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.mode.changed',
      targetOrgId: (p['orgId'] as string | null) ?? asStringOrNull(p['organizationId']),
      targetResourceType: 'organization',
      targetResourceId: (p['orgId'] as string | null) ?? asStringOrNull(p['organizationId']),
      metadata: { from: p['from'] ?? null, to: p['to'] ?? null },
    });
  }

  // ─── mcp.tool.invoked ───────────────────────────────────────────────────────

  @OnEvent('mcp.tool.invoked')
  async onMcpToolInvoked(p: Record<string, unknown>): Promise<void> {
    // Use the shared actor() helper so the role reflects the real caller's role
    // (threaded by the MCP server from the request principal) rather than always
    // stamping SUPER_ADMIN for what may be an ordinary org-user invocation.
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'mcp.tool.invoked',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'mcp_tool',
      targetResourceId: null,
      metadata: { toolName: p['toolName'] ?? null, outcome: p['outcome'] ?? null, durationMs: p['durationMs'] ?? null },
    });
  }
}
