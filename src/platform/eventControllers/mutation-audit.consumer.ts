import { Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformAuditLog, type PlatformAuditActorRole, Role } from '@kineticflux/shared-dto';
import { personOrNull } from '../../shared/events/personOrNull.js';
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
 * String-array extractor for metadata built from a payload list (e.g. the
 * changed-field NAMES on connector_app.updated). Non-string members are dropped
 * rather than persisted, so a payload that ever carried a value instead of a
 * field name cannot land a non-string blob in the audit metadata column.
 */
function asStringArrayOrNull(v: unknown): string[] | null {
  return Array.isArray(v) ? v.filter((item): item is string => typeof item === 'string') : null;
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
 * Events that only svc itself, an agent or token-svc causes, so that their payload names
 * nobody. All others have to say who did it, or null. Without either the row gets the role
 * UNKNOWN, instead of looking like the work of a machine. (svc-083-01)
 */
const SENT_BY_THE_SYSTEM: ReadonlySet<string> = new Set([
  'agent.registered',
  'alert.created',
  'alert.merged',
  'alert.resolved',
  'artifact.files_left',
  'flow.hard_deleted',
  'step_trace.flushed',
  'template.suspended', // by the number of reports; a person who does it is in the payload
  'trigger.disabled', // follows from the change of a flow, which has its own row
]);

const ACTOR_KEYS = ['actorUserId', 'updatedByUserId', 'userId', 'deletedByUserId', 'requesterUserId', 'restoredByUserId', 'createdBy'];
const saysItWasNobody = (payload: Record<string, unknown>): boolean => ACTOR_KEYS.some((key) => payload[key] === null || (typeof payload[key] === 'string' && personOrNull(payload[key]) === null));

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
 *    Fully automated events use the SYSTEM_ACTOR_USER_ID sentinel: those of
 *    SENT_BY_THE_SYSTEM, and any whose actor is null.
 *
 * GAP REPORT (events in scope that have no actorUserId in payload):
 *  - token_webhook.alert.received / token_webhook.billing.received:
 *    inbound webhook from token-svc; no human actor. Written with SYSTEM actor.
 *  - componentaimetadata.upserted / componentaimetadata.removed:
 *    payload carries actorUserId; targetOrgId is NULL (metadata is global, not
 *    org-scoped).
 *
 * Additional coverage (beyond the original 24-event list):
 *  - flow.draft.updated, flow.published, flow.reverted, flow.disabled,
 *    flow.enabled, flow_secret_binding.created, flow_secret_binding.deleted:
 *    Additional flow mutations — consumed here.
 *  - flow.hard_deleted (retention cron, SYSTEM actor), flow.restored (platform
 *    admin, SVC-SEC-051): consumed here.
 *  - alert.merged, alert.resolved; trigger.disabled: consumed here.
 *  - assist.platform_config.updated / assist.org_config.updated /
 *    assist.mode.changed: consumed here (admin mutations).
 *  - connector_app.updated / connector_app.deleted: platform-scope connector
 *    OAuth-app registrations (targetOrgId NULL — one row per vendor per
 *    deployment, backing every org's connections to that vendor).
 *
 * SVC-SEC-134 / SVC-SEC-168 (2026-07-18): the highest-privilege mutations now
 * have durable handlers (privilege/RBAC first):
 *  - user.platform_role.granted/revoked, role.created/updated/deleted,
 *    role.permissions.updated (RBAC — actor threaded via actorUserId; `userId`
 *    in these payloads is the TARGET, resolved via actorStrict()).
 *  - user.created, user.updated (admin user mgmt).
 *  - organization.created, organization.run_settings_updated (SVC-SEC-052).
 *  - tier_registry.draft_created/draft_updated/draft_deleted/published/model_capabilities.updated.
 *  - agent.created/deleted/registered/registration_token_regenerated/
 *    revoked/sessionrotated (actor nested under `actor.userId`).
 *  - template.approved/rejected/suspended/reinstated (cross-org moderation) +
 *    community_published/created/updated/archived/unarchived/deleted (SVC-SEC-168).
 *  - SVC-SEC-141 (2026-08-16, roulette 2026-08-16-admintokensv-1-1) CLOSED the
 *    admin-token-svc-proxy actor gap: org.created/updated, api_key.issued/
 *    revoked, credit_policy.updated, webhooks.updated, llm.created,
 *    model.created, model_price.set, billing_export.triggered,
 *    billing_plan/enterprise_terms.updated, promo_code.minted now all resolve
 *    the real acting PLATFORM_ADMIN via this.actor(p) — the controller threads
 *    auditActorFields(auditActorOf(user)). SYSTEM remains the fallback for any
 *    payload that omits actorUserId (e.g. org-token-svc's sibling
 *    credit_policy.updated emitter, which is out of this fix's scope).
 *  - token_svc.credit_peg.set + tier_rate.created/draft_updated/draft_deleted/published (the pricing writes
 *    that set what every tenant is charged) — actor threaded, role left to
 *    actor()'s 'UNKNOWN' because these routes gate on FLUX_PRICING_CONFIGURE.
 *
 * QUAL-149 correction: earlier revisions of this comment claimed artifact.* and
 * run.completed/failed/cost_rolled_up/vertex.usage_recorded were "consumed here"
 * — they are NOT (no matching @OnEvent handler). The authoritative coverage
 * contract is now the drift-gate spec (mutation-audit.drift.spec.ts,
 * SVC-TEST-112/116): every emit() literal must be a member of
 * {handlers here ∪ the documented explicit-skip allowlist}, so this prose can
 * no longer silently drift from reality.
 */
@Injectable()
export class MutationAuditConsumer {
  private readonly log = new Logger(MutationAuditConsumer.name);
  /** Events that were logged for having no actor. */
  private readonly withoutActor = new Set<string>();

  constructor(
    @InjectRepository(PlatformAuditLog)
    private readonly auditWrite: Repository<PlatformAuditLog>,
  ) {}

  // ─── helpers ────────────────────────────────────────────────────────────────

  private async write(row: Omit<Partial<PlatformAuditLog>, 'id' | 'createdAt'> & { action: string }): Promise<void> {
    if (row.actorUserId === SYSTEM_ACTOR_USER_ID && row.actorRole === (UNKNOWN_ACTOR_ROLE as PlatformAuditActorRole)) {
      if (SENT_BY_THE_SYSTEM.has(row.action)) row = { ...row, actorRole: SYSTEM_ACTOR_ROLE };
      else if (!this.withoutActor.has(row.action)) {
        this.withoutActor.add(row.action);
        this.log.warn(`${row.action} does not say who did it: its audit rows have the role UNKNOWN. The emitter has to send actorUserId, or null if it was no person.`);
      }
    }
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

  /**
   * SVC-SEC-134/141: some emitters nest the actor under an `actor` object
   * ({ userId, role }) — e.g. agent.* — rather than a flat field. Extract it as
   * a Record so the flat-then-nested precedence below can fall through to it.
   */
  private nestedActor(payload: Record<string, unknown>): Record<string, unknown> | null {
    const a = payload['actor'];
    return a !== null && typeof a === 'object' ? (a as Record<string, unknown>) : null;
  }

  private actor(payload: Record<string, unknown>): { actorUserId: string; actorRole: PlatformAuditActorRole } {
    // svc-25-F2, svc-969-01: route every candidate through personOrNull(), because the
    // column takes nothing but a UUID: anything else would cause a DB error and swallow the row.
    const nested = this.nestedActor(payload);
    const uid =
      personOrNull(payload['actorUserId']) ??
      personOrNull(payload['updatedByUserId']) ??
      personOrNull(payload['userId']) ??
      personOrNull(payload['deletedByUserId']) ??
      personOrNull(payload['requesterUserId']) ??
      // SVC-SEC-051: platform flow-restore threads the actor as restoredByUserId.
      personOrNull(payload['restoredByUserId']) ??
      personOrNull(payload['createdBy']) ??
      (nested ? personOrNull(nested['userId']) : null) ??
      SYSTEM_ACTOR_USER_ID;

    // Role precedence:
    //  1. The role the emitter threaded into the payload (the actor's real role).
    //  2. A role nested under the actor object.
    //  3. SYSTEM sentinel — the emitter says that there is no person: null, or the name of a job.
    //  4. 'UNKNOWN' — a real actor exists but the emitter omitted the role, or it
    //     omitted the actor too: `write` then looks whether that is as it should be.
    // Cast at this single boundary: the column is varchar(32) with no DB CHECK,
    // so values outside the narrow PlatformAuditActorRole union persist fine.
    const role = asStringOrNull(payload['actorRole']) ?? (nested ? asStringOrNull(nested['role']) : null) ?? (uid === SYSTEM_ACTOR_USER_ID && saysItWasNobody(payload) ? SYSTEM_ACTOR_ROLE : UNKNOWN_ACTOR_ROLE);

    return { actorUserId: uid, actorRole: role as PlatformAuditActorRole };
  }

  private record(actor: { actorUserId: string; actorRole: PlatformAuditActorRole }, action: string, targetOrgId: string | null, targetResourceType: string, targetResourceId: string | null, metadata: PlatformAuditLog['metadata'] = null): Promise<void> {
    return this.write({ ...actor, action, targetOrgId, targetResourceType, targetResourceId, metadata });
  }

  /**
   * Actor resolver for events whose payload `userId` field is the TARGET of the
   * mutation (the user being created / updated / granted / revoked), NOT the
   * acting admin. Resolves the actor ONLY from an explicitly-threaded
   * `actorUserId` (or a nested actor), never from `userId`, so the target is
   * never mis-recorded as the actor (SVC-SEC-134/141). The controller threads
   * the acting admin into `actorUserId`; absent that we fall back to SYSTEM.
   */
  private actorStrict(payload: Record<string, unknown>): { actorUserId: string; actorRole: PlatformAuditActorRole } {
    const nested = this.nestedActor(payload);
    const uid = personOrNull(payload['actorUserId']) ?? (nested ? personOrNull(nested['userId']) : null) ?? SYSTEM_ACTOR_USER_ID;
    const role = asStringOrNull(payload['actorRole']) ?? (nested ? asStringOrNull(nested['role']) : null) ?? (uid === SYSTEM_ACTOR_USER_ID && saysItWasNobody(payload) ? SYSTEM_ACTOR_ROLE : UNKNOWN_ACTOR_ROLE);
    return { actorUserId: uid, actorRole: role as PlatformAuditActorRole };
  }

  // ─── flow.* ─────────────────────────────────────────────────────────────────

  @OnEvent('flow.created')
  async onFlowCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.created', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), { basedOnTemplateId: p['basedOnTemplateId'] ?? null });
  }

  @OnEvent('flow.updated')
  async onFlowUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.updated', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']));
  }

  @OnEvent('flow.draft.updated')
  async onFlowDraftUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.draft.updated', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), { flowVersionId: p['flowVersionId'] ?? null, versionNumber: p['versionNumber'] ?? null });
  }

  @OnEvent('flow.published')
  async onFlowPublished(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.published', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), { flowVersionId: p['flowVersionId'] ?? null, versionNumber: p['versionNumber'] ?? null });
  }

  @OnEvent('flow.reverted')
  async onFlowReverted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.reverted', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), {
      fromVersionId: p['fromVersionId'] ?? null,
      toVersionId: p['toVersionId'] ?? null,
      versionNumber: p['versionNumber'] ?? null,
    });
  }

  @OnEvent('flow.disabled')
  async onFlowDisabled(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.disabled', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']));
  }

  @OnEvent('flow.enabled')
  async onFlowEnabled(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.enabled', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']));
  }

  @OnEvent('flow.deleted')
  async onFlowDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.deleted', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), { deletedAt: p['deletedAt'] ?? null });
  }

  @OnEvent('flow_secret_binding.created')
  async onFlowSecretBindingCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow_secret_binding.created', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), {
      secretRefId: p['secretRefId'] ?? null,
      nodeId: p['nodeId'] ?? null,
      fieldPath: p['fieldPath'] ?? null,
      flowVersionId: p['flowVersionId'] ?? null,
    });
  }

  @OnEvent('flow_secret_binding.deleted')
  async onFlowSecretBindingDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow_secret_binding.deleted', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), {
      secretRefId: p['secretRefId'] ?? null,
      nodeId: p['nodeId'] ?? null,
      fieldPath: p['fieldPath'] ?? null,
      flowVersionId: p['flowVersionId'] ?? null,
    });
  }

  // ─── connector_instance.* ───────────────────────────────────────────────────

  /** Main connector-instance service emits 'connector_instance.*' (underscore). */
  @OnEvent('connector_instance.created')
  async onConnectorInstanceCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'connector_instance.created', asStringOrNull(p['organizationId']), 'connector_instance', asStringOrNull(p['connectorInstanceId']), {
      connectorId: p['connectorId'] ?? null,
      name: p['name'] ?? null,
      source: p['source'] ?? null,
    });
  }

  @OnEvent('connector_instance.updated')
  async onConnectorInstanceUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'connector_instance.updated', asStringOrNull(p['organizationId']), 'connector_instance', asStringOrNull(p['connectorInstanceId']));
  }

  @OnEvent('connector_instance.deleted')
  async onConnectorInstanceDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'connector_instance.deleted', asStringOrNull(p['organizationId']), 'connector_instance', asStringOrNull(p['connectorInstanceId']));
  }

  // ─── connector_app.* ────────────────────────────────────────────────────────

  /**
   * Platform-scope connector OAuth-app registrations (`connector_oauth_apps`) —
   * one row per vendor per DEPLOYMENT, so there is no targetOrgId: these
   * credentials back every org's connections to that vendor, which is exactly
   * why the mutation belongs in the platform audit sink.
   *
   * `changedFields` is a list of field NAMES the emitter built from a fixed
   * allowlist; the emitting service never puts a secret VALUE in the payload.
   */
  @OnEvent('connector_app.updated')
  async onConnectorAppUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'connector_app.updated', null, 'connector_app', asStringOrNull(p['vendor']), { changedFields: asStringArrayOrNull(p['changedFields']) });
  }

  @OnEvent('connector_app.deleted')
  async onConnectorAppDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'connector_app.deleted', null, 'connector_app', asStringOrNull(p['vendor']));
  }

  // ─── trigger.* ──────────────────────────────────────────────────────────────

  @OnEvent('trigger.created')
  async onTriggerCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'trigger.created', asStringOrNull(p['organizationId']), 'trigger', asStringOrNull(p['triggerId']), { flowId: p['flowId'] ?? null });
  }

  @OnEvent('trigger.updated')
  async onTriggerUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'trigger.updated', asStringOrNull(p['organizationId']), 'trigger', asStringOrNull(p['triggerId']), { flowId: p['flowId'] ?? null });
  }

  /**
   * HIGH-1: an operator supplying a VENDOR-MINTED signing secret changes what
   * authenticates an internet-facing endpoint, so it is audited on its own
   * action rather than folded into `trigger.updated` — "who made this trigger
   * start verifying, and when" must be answerable without inference.
   *
   * The payload is ids only; the secret never reaches the emitter, the log or
   * this row.
   */
  @OnEvent('trigger.signing_secret_set')
  async onTriggerSigningSecretSet(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'trigger.signing_secret_set', asStringOrNull(p['organizationId']), 'trigger', asStringOrNull(p['triggerId']), { flowId: p['flowId'] ?? null });
  }

  @OnEvent('trigger.deleted')
  async onTriggerDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'trigger.deleted', asStringOrNull(p['organizationId']), 'trigger', asStringOrNull(p['triggerId']), { flowId: p['flowId'] ?? null });
  }

  @OnEvent('trigger.disabled')
  async onTriggerDisabled(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'trigger.disabled', asStringOrNull(p['organizationId']), 'trigger', asStringOrNull(p['triggerId']), { flowId: p['flowId'] ?? null, reason: p['reason'] ?? null });
  }

  // ─── secretref.* ────────────────────────────────────────────────────────────

  @OnEvent('secretref.created')
  async onSecretRefCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'secretref.created', asStringOrNull(p['organizationId']), 'secret_ref', asStringOrNull(p['secretRefId']));
  }

  @OnEvent('secretref.updated')
  async onSecretRefUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'secretref.updated', asStringOrNull(p['organizationId']), 'secret_ref', asStringOrNull(p['secretRefId']));
  }

  @OnEvent('secretref.deleted')
  async onSecretRefDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'secretref.deleted', asStringOrNull(p['organizationId']), 'secret_ref', asStringOrNull(p['secretRefId']), { hardDeleted: p['hardDeleted'] ?? null });
  }

  // ─── run.* ──────────────────────────────────────────────────────────────────

  @OnEvent('run.enqueued')
  async onRunEnqueued(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'run.enqueued', asStringOrNull(p['organizationId']), 'flow_run', asStringOrNull(p['flowRunId']), { flowVersionId: p['flowVersionId'] ?? null, mode: p['mode'] ?? null });
  }

  @OnEvent('run.partial_enqueued')
  async onRunPartialEnqueued(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'run.partial_enqueued', asStringOrNull(p['organizationId']), 'flow_run', asStringOrNull(p['flowRunId']), { targetVertexId: p['targetVertexId'] ?? null });
  }

  @OnEvent('run.single_vertex_enqueued')
  async onRunSingleVertexEnqueued(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'run.single_vertex_enqueued', asStringOrNull(p['organizationId']), 'flow_run', asStringOrNull(p['flowRunId']), { targetVertexId: p['targetVertexId'] ?? null });
  }

  @OnEvent('run.cancelled')
  async onRunCancelled(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'run.cancelled', asStringOrNull(p['organizationId']), 'flow_run', asStringOrNull(p['flowRunId']), { flowId: p['flowId'] ?? null, flowName: p['flowName'] ?? null });
  }

  // ─── artifact.files_left ────────────────────────────────────────────────────

  /**
   * Files in a bucket of the customer that svc could not delete before it dropped its last
   * record of them, because their connection was deleted. One event for each destination in
   * a partition, so this is the only place that still names them. (svc-945-01)
   */
  @OnEvent('artifact.files_left')
  async onArtifactFilesLeft(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'artifact.files_left', asStringOrNull(p['organizationId']), 'connector_instance', asStringOrNull(p['connectorInstanceId']), {
      bucket: p['bucket'] ?? null,
      endpoint: p['endpoint'] ?? null,
      files: p['files'] ?? null,
      bucketKeys: asStringArrayOrNull(p['bucketKeys']),
      partition: p['partition'] ?? null,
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
    return this.record({ actorUserId: SYSTEM_ACTOR_USER_ID, actorRole: SYSTEM_ACTOR_ROLE }, 'step_trace.flushed', asStringOrNull(p['organizationId']), 'run_artifact', asStringOrNull(p['runId']), {
      blockCount: p['blockCount'] ?? null,
      sizeBytes: p['sizeBytes'] ?? null,
      flowId: p['flowId'] ?? null,
    });
  }

  // ─── alert.* ────────────────────────────────────────────────────────────────

  @OnEvent('alert.created')
  async onAlertCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'alert.created', asStringOrNull(p['organizationId']), 'alert', asStringOrNull(p['alertId']), { kind: p['kind'] ?? null, severity: p['severity'] ?? null, source: p['source'] ?? null, sourceId: p['sourceId'] ?? null });
  }

  @OnEvent('alert.merged')
  async onAlertMerged(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'alert.merged', asStringOrNull(p['organizationId']), 'alert', asStringOrNull(p['alertId']), { kind: p['kind'] ?? null, count: p['count'] ?? null });
  }

  @OnEvent('alert.resolved')
  async onAlertResolved(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'alert.resolved', asStringOrNull(p['organizationId']), 'alert', asStringOrNull(p['alertId']), { kind: p['kind'] ?? null, via: p['via'] ?? null, recoveryAlertId: p['recoveryAlertId'] ?? null });
  }

  // ─── pro_service_quote.* ────────────────────────────────────────────────────

  @OnEvent('pro_service_quote.submitted')
  async onProServiceQuoteSubmitted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'pro_service_quote.submitted', asStringOrNull(p['organizationId']), 'pro_service_quote', asStringOrNull(p['quoteId']), { flowId: p['flowId'] ?? null });
  }

  @OnEvent('pro_service_quote.closed')
  async onProServiceQuoteClosed(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'pro_service_quote.closed', asStringOrNull(p['organizationId']), 'pro_service_quote', asStringOrNull(p['quoteId']), { closeReason: p['closeReason'] ?? null, closedByUserId: p['closedByUserId'] ?? null });
  }

  @OnEvent('pro_service_quote.notes_updated')
  async onProServiceQuoteNotesUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'pro_service_quote.notes_updated', asStringOrNull(p['organizationId']), 'pro_service_quote', asStringOrNull(p['quoteId']), { field: p['field'] ?? null });
  }

  @OnEvent('pro_service_quote.in_progress')
  async onProServiceQuoteInProgress(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'pro_service_quote.in_progress', asStringOrNull(p['organizationId']), 'pro_service_quote', asStringOrNull(p['quoteId']), { assignedAdminUserId: p['assignedAdminUserId'] ?? null });
  }

  @OnEvent('pro_service_quote.assigned')
  async onProServiceQuoteAssigned(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'pro_service_quote.assigned', asStringOrNull(p['organizationId']), 'pro_service_quote', asStringOrNull(p['quoteId']), { assignedAdminUserId: p['assignedAdminUserId'] ?? null });
  }

  // ─── token_webhook.* ────────────────────────────────────────────────────────

  /**
   * GAP: token_webhook events carry no actorUserId — they are inbound
   * webhook calls from the token-svc. Written with SYSTEM_ACTOR_USER_ID.
   */
  @OnEvent('token_webhook.alert.received')
  async onTokenWebhookAlertReceived(p: Record<string, unknown>): Promise<void> {
    return this.record({ actorUserId: SYSTEM_ACTOR_USER_ID, actorRole: SYSTEM_ACTOR_ROLE }, 'token_webhook.alert.received', asStringOrNull(p['organizationId']), 'token_budget', null, {
      eventType: p['eventType'] ?? null,
      meterSlug: p['meterSlug'] ?? null,
      periodKey: p['periodKey'] ?? null,
      thresholdKind: p['thresholdKind'] ?? null,
      spentCredits: p['spentCredits'] ?? null,
      allotmentCredits: p['allotmentCredits'] ?? null,
    });
  }

  @OnEvent('token_webhook.billing.received')
  async onTokenWebhookBillingReceived(p: Record<string, unknown>): Promise<void> {
    return this.record({ actorUserId: SYSTEM_ACTOR_USER_ID, actorRole: SYSTEM_ACTOR_ROLE }, 'token_webhook.billing.received', asStringOrNull(p['organizationId']), 'token_budget', null, {
      currency: p['currency'] ?? null,
      period: p['period'] ?? null,
      totalCents: p['totalCents'] ?? null,
    });
  }

  // ─── token_svc.* ────────────────────────────────────────────────────────────

  /**
   * SVC-SEC-141: the admin-token-svc proxy controller now threads the acting
   * admin's identity (auditActorFields(auditActorOf(user))) into every mutation
   * it emits, so these read the real actor via the shared actor() helper —
   * SYSTEM_ACTOR_USER_ID/SYSTEM_ACTOR_ROLE remains the fallback for any payload
   * that omits it (there is currently no such emitter, but the fallback is
   * cheap and keeps this handler from throwing on an unexpected shape).
   * Some events still carry no orgId — targetOrgId from orgId field when present.
   */
  @OnEvent('token_svc.org.created')
  async onTokenSvcOrgCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.org.created', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']), { name: p['name'] ?? null });
  }

  @OnEvent('token_svc.org.updated')
  async onTokenSvcOrgUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.org.updated', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']));
  }

  @OnEvent('token_svc.org.reparented')
  async onTokenSvcOrgReparented(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.org.reparented', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']), { parentOrgId: p['parentOrgId'] ?? null });
  }

  @OnEvent('token_svc.org.encryption_key_rotated')
  async onTokenSvcOrgEncryptionKeyRotated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.org.encryption_key_rotated', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']), { keyVersion: p['keyVersion'] ?? null });
  }

  @OnEvent('token_svc.api_key.issued')
  async onTokenSvcApiKeyIssued(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.api_key.issued', asStringOrNull(p['orgId']), 'token_api_key', asStringOrNull(p['keyId']), { keyPrefix: p['keyPrefix'] ?? null });
  }

  @OnEvent('token_svc.api_key.revoked')
  async onTokenSvcApiKeyRevoked(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.api_key.revoked', asStringOrNull(p['orgId']), 'token_api_key', asStringOrNull(p['keyId']));
  }

  @OnEvent('token_svc.webhooks.updated')
  async onTokenSvcWebhooksUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.webhooks.updated', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']));
  }

  /** GAP: no orgId in payload — token_svc LLM/model entries are global. */
  @OnEvent('token_svc.llm.created')
  async onTokenSvcLlmCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.llm.created', null, 'token_llm', asStringOrNull(p['llmId']), { slug: p['slug'] ?? null });
  }

  @OnEvent('token_svc.model.created')
  async onTokenSvcModelCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.model.created', null, 'token_model', asStringOrNull(p['modelId']), { llmId: p['llmId'] ?? null, slug: p['slug'] ?? null });
  }

  @OnEvent('token_svc.model_price.set')
  async onTokenSvcModelPriceSet(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.model_price.set', null, 'token_model', asStringOrNull(p['modelId']), { priceId: p['priceId'] ?? null });
  }

  @OnEvent('token_svc.billing_export.triggered')
  async onTokenSvcBillingExportTriggered(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.billing_export.triggered', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']), { period: p['period'] ?? null, runId: p['runId'] ?? null });
  }

  /**
   * FLUX-UX-3 C2 (T5) — ops manual credit-grant capability.
   * AdminTokenSvcController.issueCreditGrant threads `actorUserId`/`actorRole`
   * from the verified JWT, so the shared actor() helper (not the SYSTEM
   * sentinel) resolves it correctly — as do its token_svc.* siblings above
   * (SVC-SEC-141). A financial mutation is exactly the case the platform audit
   * trail exists for.
   */
  @OnEvent('token_svc.credit_grant.created')
  async onTokenSvcCreditGrantCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.credit_grant.created', asStringOrNull(p['orgId']), 'credit_grant', asStringOrNull(p['grantId']), { amountCredits: p['amountCredits'] ?? null });
  }

  /**
   * Flux credit PRICING mutations (roulette 2026-08-11-admintokensv-1-2) — the
   * peg and the tier rate cards decide what every tenant is charged, so they are
   * durably audited like the grant above. They are platform-global (no orgId),
   * hence targetOrgId NULL. Both carry a real `actorUserId` from the verified
   * JWT but deliberately NO actorRole: the routes are gated on
   * FLUX_PRICING_CONFIGURE rather than PLATFORM_ADMIN, so actor() resolves
   * 'UNKNOWN' — a real actor whose role the emitter did not claim — instead of
   * asserting a role the request never proved.
   */
  @OnEvent('token_svc.credit_peg.set')
  async onTokenSvcCreditPegSet(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.credit_peg.set', null, 'credit_peg', asStringOrNull(p['pegId']), { creditValueMicroCents: p['creditValueMicroCents'] ?? null, effectiveFrom: p['effectiveFrom'] ?? null });
  }

  @OnEvent('token_svc.tier_rate.created')
  async onTokenSvcTierRateCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.tier_rate.created', null, 'tier_credit_rate', asStringOrNull(p['rateId']), { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null });
  }

  @OnEvent('token_svc.tier_rate.draft_updated')
  async onTokenSvcTierRateDraftUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.tier_rate.draft_updated', null, 'tier_credit_rate', asStringOrNull(p['rateId']), { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null, fields: p['fields'] ?? null });
  }

  @OnEvent('token_svc.tier_rate.draft_deleted')
  async onTokenSvcTierRateDraftDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.tier_rate.draft_deleted', null, 'tier_credit_rate', asStringOrNull(p['rateId']), { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null });
  }

  @OnEvent('token_svc.tier_rate.published')
  async onTokenSvcTierRatePublished(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.tier_rate.published', null, 'tier_credit_rate', asStringOrNull(p['rateId']), { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null, blendedMarginBps: p['blendedMarginBps'] ?? null });
  }

  // ─── componentaimetadata.* ──────────────────────────────────────────────────

  /**
   * GAP: componentaimetadata events have no orgId — ComponentAIMetadata is a
   * global catalogue (not org-scoped). targetOrgId written as NULL.
   */
  @OnEvent('componentaimetadata.upserted')
  async onComponentAiMetadataUpserted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'componentaimetadata.upserted', null, 'component_ai_metadata', asStringOrNull(p['componentId']), { summarySource: p['summarySource'] ?? null, notesSource: p['notesSource'] ?? null });
  }

  @OnEvent('componentaimetadata.removed')
  async onComponentAiMetadataRemoved(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'componentaimetadata.removed', null, 'component_ai_metadata', asStringOrNull(p['componentId']));
  }

  // ─── assist.* ───────────────────────────────────────────────────────────────

  @OnEvent('assist.conversation.created')
  async onAssistConversationCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.conversation.created', asStringOrNull(p['organizationId']), 'assist_conversation', asStringOrNull(p['conversationId']), { flowId: p['flowId'] ?? null });
  }

  @OnEvent('assist.conversation.reset')
  async onAssistConversationReset(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.conversation.reset', asStringOrNull(p['organizationId']), 'assist_conversation', asStringOrNull(p['conversationId']), { flowId: p['flowId'] ?? null });
  }

  @OnEvent('assist.message.created')
  async onAssistMessageCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.message.created', asStringOrNull(p['organizationId']), 'assist_conversation', asStringOrNull(p['conversationId']), { messageId: p['messageId'] ?? null, role: p['role'] ?? null });
  }

  @OnEvent('assist.message.completed')
  async onAssistMessageCompleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.message.completed', asStringOrNull(p['organizationId']), 'assist_conversation', asStringOrNull(p['messageId']), {
      inputTokens: p['inputTokens'] ?? null,
      outputTokens: p['outputTokens'] ?? null,
      costUsd: p['costUsd'] ?? null,
      modelId: p['modelId'] ?? null,
    });
  }

  @OnEvent('assist.flow.mutated')
  async onAssistFlowMutated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.flow.mutated', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), {
      conversationId: p['conversationId'] ?? null,
      vertexCount: p['vertexCount'] ?? null,
      edgeCount: p['edgeCount'] ?? null,
    });
  }

  // FU-9: a one-click Assist undo is audited distinctly from a forward mutation.
  @OnEvent('assist.flow.reverted')
  async onAssistFlowReverted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.flow.reverted', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), {
      conversationId: p['conversationId'] ?? null,
      vertexCount: p['vertexCount'] ?? null,
      edgeCount: p['edgeCount'] ?? null,
    });
  }

  @OnEvent('assist.secret.created_from_form')
  async onAssistSecretCreatedFromForm(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.secret.created_from_form', asStringOrNull(p['organizationId']), 'secret_ref', asStringOrNull(p['secretRefId']), { flowId: p['flowId'] ?? null });
  }

  // ─── assist config (assist.platform_config / assist.org_config / assist.mode) ─

  @OnEvent('assist.platform_config.updated')
  async onAssistPlatformConfigUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.platform_config.updated', null, 'assist_platform_config', asStringOrNull(p['assistPlatformConfigId']), { provider: p['provider'] ?? null, modelId: p['modelId'] ?? null, rotatedKey: p['rotatedKey'] ?? null });
  }

  @OnEvent('assist.org_config.updated')
  async onAssistOrgConfigUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.org_config.updated', asStringOrNull(p['organizationId']), 'assist_org_config', null, { provider: p['provider'] ?? null, modelId: p['modelId'] ?? null, rotatedKey: p['rotatedKey'] ?? null });
  }

  @OnEvent('assist.mode.changed')
  async onAssistModeChanged(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'assist.mode.changed', asStringOrNull(p['orgId']) ?? asStringOrNull(p['organizationId']), 'organization', asStringOrNull(p['orgId']) ?? asStringOrNull(p['organizationId']), {
      from: p['from'] ?? null,
      to: p['to'] ?? null,
    });
  }

  /**
   * SVC-SEC-094 — the org's personal-BYO-key policy flipped. Audited in its own
   * right rather than folded into `assist.org_config.updated`: turning it OFF
   * re-enables every user's personal Assist key for the org, which is a
   * governance loosening an auditor must be able to find on its own.
   */
  @OnEvent('assist.byo_policy.changed')
  async onAssistByoPolicyChanged(p: Record<string, unknown>): Promise<void> {
    const orgId = asStringOrNull(p['organizationId']);
    return this.record(this.actor(p), 'assist.byo_policy.changed', orgId, 'organization', orgId, { from: p['from'] ?? null, to: p['to'] ?? null });
  }

  // ─── mcp.tool.invoked ───────────────────────────────────────────────────────

  @OnEvent('mcp.tool.invoked')
  async onMcpToolInvoked(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'mcp.tool.invoked', asStringOrNull(p['organizationId']), 'mcp_tool', null, { toolName: p['toolName'] ?? null, outcome: p['outcome'] ?? null, durationMs: p['durationMs'] ?? null });
  }

  // ─── mcp_server.tool.invoked ─────────────────────────────────────────────────

  /**
   * Program D's VIRTUAL MCP SERVER dispatch path (`McpServerAuditService`),
   * distinct from the `mcp.tool.invoked` handler above (that one belongs to the
   * Assist `src/mcp/` feature). Every `tools/call` / `kf_get_run_result` emits
   * exactly one of these from the dispatcher's `finally`, so this handler
   * mirrors the whole invocation stream into the durable audit sink.
   *
   * Actor mapping: the payload is actor-KIND-flavored, not user-flavored —
   * `actorId` is a user uuid when `actorKind === 'user'`, but an OAuth
   * `client_<32hex>` id when it is 'client'. `actorUserId` is a uuid column, so
   * a client id CANNOT be written there (the INSERT would fail and write()
   * would swallow the row entirely); client invocations are stamped with the
   * SYSTEM actor and the real client id is preserved in `metadata.actorId`.
   * Normalizing the user case into `actorUserId` lets the shared actor() helper
   * own the role precedence (including a role an emitter threads later).
   *
   * The payload type (`McpServerToolInvokedPayload`) carries no tool inputs and
   * no flow outputs by construction, so mirroring it here cannot leak argument
   * or result data.
   */
  @OnEvent('mcp_server.tool.invoked')
  async onMcpServerToolInvoked(p: Record<string, unknown>): Promise<void> {
    const actorKind = asStringOrNull(p['actorKind']);
    const actorId = asStringOrNull(p['actorId']);
    const isUserActor = actorKind === 'user' && actorId !== null;
    const { actorUserId, actorRole } = this.actor({ ...p, actorUserId: isUserActor ? actorId : null });
    await this.write({
      actorUserId,
      actorRole,
      action: 'mcp_server.tool.invoked',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'mcp_server',
      targetResourceId: asStringOrNull(p['mcpServerId']),
      metadata: {
        toolName: p['toolName'] ?? null,
        outcome: p['outcome'] ?? null,
        durationMs: p['durationMs'] ?? null,
        flowRunId: p['flowRunId'] ?? null,
        errorId: p['errorId'] ?? null,
        actorKind: actorKind,
        actorId: actorId,
      },
    });
  }

  // ─── oauth.consent.revoked (svc-071-01 — a connected app was cut off) ────────

  /** `userId` is whose connection it was; the actor is that same person or an admin of the organization. */
  @OnEvent('oauth.consent.revoked')
  async onOauthConsentRevoked(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'oauth.consent.revoked', asStringOrNull(p['organizationId']), 'oauth_consent', asStringOrNull(p['consentGrantId']), {
      userId: p['userId'] ?? null,
      clientId: p['clientId'] ?? null,
      mcpServerId: p['mcpServerId'] ?? null,
    });
  }

  // ─── membership.grant_blocked (SVC-SEC-002 — blocked cross-org vault-role grant) ─

  /**
   * A platform-derived MEMBERSHIP_MANAGE holder was refused a cross-org grant of
   * a vault-authority role (org ADMIN/OWNER). This is a privileged SECURITY event
   * — record who attempted it, in which org, and which role/permissions were
   * blocked. `targetUserId` is the intended grantee (often the attacker's own
   * userId in a self-grant).
   */
  @OnEvent('membership.grant_blocked')
  async onMembershipGrantBlocked(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'membership.grant_blocked', asStringOrNull(p['organizationId']), 'role_membership', asStringOrNull(p['targetUserId']), {
      attemptedRoleENUM: p['attemptedRoleENUM'] ?? null,
      operation: p['operation'] ?? null,
      blockedPermissions: p['blockedPermissions'] ?? null,
      reason: p['reason'] ?? null,
      roleMembershipId: p['roleMembershipId'] ?? null,
    });
  }

  // ─── membership.* while staff act as somebody (svc-1010-01) ──────────────────

  /**
   * Who got which role by staff that acted as a member. The request itself has a row too, but only with
   * its route, and the event log is emptied after some weeks. What members do themselves is activity of
   * the organization, and has no row here.
   */
  @OnEvent('membership.created')
  onMembershipCreated(p: Record<string, unknown>): Promise<void> {
    return this.membershipByStaff('membership.created', p);
  }

  @OnEvent('membership.updated')
  onMembershipUpdated(p: Record<string, unknown>): Promise<void> {
    return this.membershipByStaff('membership.updated', p);
  }

  @OnEvent('membership.deleted')
  onMembershipDeleted(p: Record<string, unknown>): Promise<void> {
    return this.membershipByStaff('membership.deleted', p);
  }

  // ─── invitation.* (org email invitations; never store plaintext token or tokenHash) ─

  @OnEvent('invitation.created')
  onInvitationCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'invitation.created', asStringOrNull(p['organizationId']), 'organization_invitation', asStringOrNull(p['invitationId']), {
      roleENUM: p['roleENUM'] ?? null,
      email: p['email'] ?? null,
      invitationSent: p['invitationSent'] ?? null,
    });
  }

  @OnEvent('invitation.resent')
  onInvitationResent(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'invitation.resent', asStringOrNull(p['organizationId']), 'organization_invitation', asStringOrNull(p['invitationId']), {
      roleENUM: p['roleENUM'] ?? null,
      email: p['email'] ?? null,
      invitationSent: p['invitationSent'] ?? null,
    });
  }

  @OnEvent('invitation.revoked')
  onInvitationRevoked(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'invitation.revoked', asStringOrNull(p['organizationId']), 'organization_invitation', asStringOrNull(p['invitationId']), {
      roleENUM: p['roleENUM'] ?? null,
    });
  }

  @OnEvent('invitation.accepted')
  onInvitationAccepted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'invitation.accepted', asStringOrNull(p['organizationId']), 'organization_invitation', asStringOrNull(p['invitationId']), {
      roleENUM: p['roleENUM'] ?? null,
      acceptedByUserId: asStringOrNull(p['acceptedByUserId']),
      roleMembershipId: asStringOrNull(p['roleMembershipId']),
    });
  }

  @OnEvent('invitation.accept_blocked')
  onInvitationAcceptBlocked(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'invitation.accept_blocked', asStringOrNull(p['organizationId']), 'organization_invitation', asStringOrNull(p['invitationId']), {
      roleENUM: p['roleENUM'] ?? null,
      reason: p['reason'] ?? null,
      blockedPermissions: Array.isArray(p['blockedPermissions']) ? p['blockedPermissions'] : [],
    });
  }

  private async membershipByStaff(action: string, p: Record<string, unknown>): Promise<void> {
    if (!getImpersonationContext()) return;
    const roleId = asStringOrNull(p['roleId']);
    const role = roleId && (await this.auditWrite.manager.findOneBy(Role, { roleId }).catch(() => null));
    await this.write({
      ...this.actorStrict(p),
      action,
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'role_membership',
      targetResourceId: asStringOrNull(p['userId']),
      metadata: { roleENUM: (role && role.roleENUM) ?? null, roleId, isActive: p['isActive'] ?? null, roleMembershipId: p['roleMembershipId'] ?? null },
    });
  }

  // ─── platform_setting.updated (svc-080-03) ───────────────────────────────────

  @OnEvent('platform_setting.updated')
  async onPlatformSettingUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'platform_setting.updated', null, 'platform_setting', asStringOrNull(p['key']), { oldValue: p['oldValue'] ?? null, newValue: p['newValue'] ?? null });
  }

  // ─── user.platform_role.* (SVC-SEC-134 — highest-privilege grants) ───────────

  @OnEvent('user.platform_role.granted')
  async onUserPlatformRoleGranted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'user.platform_role.granted', null, 'user', asStringOrNull(p['userId']), { roleENUM: p['roleENUM'] ?? null, roleMembershipId: p['roleMembershipId'] ?? null });
  }

  @OnEvent('user.platform_role.revoked')
  async onUserPlatformRoleRevoked(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'user.platform_role.revoked', null, 'user', asStringOrNull(p['userId']), { roleMembershipId: p['roleMembershipId'] ?? null, roleId: p['roleId'] ?? null });
  }

  // ─── role.* (SVC-SEC-134 — RBAC edits) ───────────────────────────────────────

  @OnEvent('role.created')
  async onRoleCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'role.created', null, 'role', asStringOrNull(p['roleId']), { name: p['name'] ?? null });
  }

  @OnEvent('role.updated')
  async onRoleUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'role.updated', null, 'role', asStringOrNull(p['roleId']), { name: p['name'] ?? null, description: p['description'] ?? null });
  }

  @OnEvent('role.deleted')
  async onRoleDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'role.deleted', null, 'role', asStringOrNull(p['roleId']));
  }

  @OnEvent('role.permissions.updated')
  async onRolePermissionsUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'role.permissions.updated', null, 'role', asStringOrNull(p['roleId']), { permissionIds: p['permissionIds'] ?? null });
  }

  // ─── user.* (admin user management) ──────────────────────────────────────────

  @OnEvent('user.created')
  async onUserCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'user.created', null, 'user', asStringOrNull(p['userId']), { emailOrUserName: p['emailOrUserName'] ?? null, mustChangePassword: p['mustChangePassword'] ?? null });
  }

  @OnEvent('user.set_password_link.sent')
  async onUserSetPasswordLinkSent(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'user.set_password_link.sent', null, 'user', asStringOrNull(p['userId']), { setPasswordLinkSent: p['setPasswordLinkSent'] ?? null });
  }

  @OnEvent('user.updated')
  async onUserUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actorStrict(p), 'user.updated', null, 'user', asStringOrNull(p['userId']), { isAccountActive: p['isAccountActive'] ?? null });
  }

  // ─── organization.* (platform-admin org lifecycle) ───────────────────────────

  @OnEvent('organization.created')
  async onOrganizationCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'organization.created', asStringOrNull(p['organizationId']), 'organization', asStringOrNull(p['organizationId']), { name: p['name'] ?? null, slug: p['slug'] ?? null });
  }

  // SVC-SEC-052: cross-org run-settings patch (updatedByUserId threaded).
  @OnEvent('organization.run_settings_updated')
  async onOrganizationRunSettingsUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'organization.run_settings_updated', asStringOrNull(p['organizationId']), 'organization', asStringOrNull(p['organizationId']), { runsMinScheduleIntervalSeconds: p['runsMinScheduleIntervalSeconds'] ?? null });
  }

  // ─── flow (platform-admin / retention) ───────────────────────────────────────

  /** Retention cron hard-delete — no interactive actor (SYSTEM). */
  @OnEvent('flow.hard_deleted')
  async onFlowHardDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.hard_deleted', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']), { deletedAt: p['deletedAt'] ?? null, retentionDays: p['retentionDays'] ?? null });
  }

  // SVC-SEC-051: cross-org platform flow restore (restoredByUserId threaded).
  @OnEvent('flow.restored')
  async onFlowRestored(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'flow.restored', asStringOrNull(p['organizationId']), 'flow', asStringOrNull(p['flowId']));
  }

  // ─── tier_registry.* (platform-admin tier authoring) ─────────────────────────

  @OnEvent('tier_registry.draft_created')
  async onTierRegistryDraftCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'tier_registry.draft_created', null, 'tier_registry', asStringOrNull(p['id']), { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null });
  }

  @OnEvent('tier_registry.draft_updated')
  async onTierRegistryDraftUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'tier_registry.draft_updated', null, 'tier_registry', asStringOrNull(p['id']), { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null, fields: p['fields'] ?? null });
  }

  @OnEvent('tier_registry.draft_deleted')
  async onTierRegistryDraftDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'tier_registry.draft_deleted', null, 'tier_registry', asStringOrNull(p['id']), { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null });
  }

  @OnEvent('tier_registry.published')
  async onTierRegistryPublished(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'tier_registry.published', null, 'tier_registry', asStringOrNull(p['id']), { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null });
  }

  @OnEvent('tier_registry.model_capabilities.updated')
  async onTierRegistryModelCapabilitiesUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'tier_registry.model_capabilities.updated', null, 'tier_registry', null, { provider: p['provider'] ?? null, modelSlug: p['modelSlug'] ?? null });
  }

  // ─── agent.* (actor nested under `actor.userId`) ─────────────────────────────

  @OnEvent('agent.created')
  async onAgentCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.created', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']));
  }

  @OnEvent('agent.deleted')
  async onAgentDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.deleted', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']));
  }

  /** Unauthenticated agent self-registration — no user actor (SYSTEM). */
  @OnEvent('agent.registered')
  async onAgentRegistered(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.registered', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']), {
      sourceIp: p['sourceIp'] ?? null,
      ...(p['keyFingerprint'] === undefined ? {} : { keyFingerprint: p['keyFingerprint'] }),
    });
  }

  @OnEvent('agent.registration_token_regenerated')
  async onAgentRegistrationTokenRegenerated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.registration_token_regenerated', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']));
  }

  @OnEvent('agent.revoked')
  async onAgentRevoked(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.revoked', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']));
  }

  @OnEvent('agent.enrolment_code_created')
  async onAgentEnrolmentCodeCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.enrolment_code_created', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']));
  }

  @OnEvent('agent.key_enrolled')
  async onAgentKeyEnrolled(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.key_enrolled', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']), { keyFingerprint: p['keyFingerprint'] ?? null });
  }

  @OnEvent('agent.key_removed')
  async onAgentKeyRemoved(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.key_removed', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']), { keyFingerprint: p['keyFingerprint'] ?? null });
  }

  @OnEvent('agent.secret_delivery_changed')
  async onAgentSecretDeliveryChanged(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.secret_delivery_changed', asStringOrNull(p['organizationId']), 'organization', asStringOrNull(p['organizationId']), { enabled: p['enabled'] === true });
  }

  @OnEvent('agent.secrets_refused')
  async onAgentSecretsRefused(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.secrets_refused', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']), { count: p['count'] ?? null, code: p['code'] ?? null });
  }

  @OnEvent('agent.sessionrotated')
  async onAgentSessionRotated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'agent.sessionrotated', asStringOrNull(p['organizationId']), 'agent', asStringOrNull(p['agentId']));
  }

  // ─── template.* (SVC-SEC-168 — cross-org moderation + lifecycle) ─────────────

  @OnEvent('template.approved')
  async onTemplateApproved(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.approved', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']));
  }

  @OnEvent('template.rejected')
  async onTemplateRejected(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.rejected', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']), { reason: p['reason'] ?? null });
  }

  @OnEvent('template.suspended')
  async onTemplateSuspended(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.suspended', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']), { trigger: p['trigger'] ?? null });
  }

  @OnEvent('template.reinstated')
  async onTemplateReinstated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.reinstated', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']));
  }

  /** Community publish trigger — payload carries no actor (SYSTEM). */
  @OnEvent('template.community_published')
  async onTemplateCommunityPublished(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.community_published', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']), { mode: p['mode'] ?? null });
  }

  @OnEvent('template.created')
  async onTemplateCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.created', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']), { scope: p['scope'] ?? null, name: p['name'] ?? null });
  }

  @OnEvent('template.updated')
  async onTemplateUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.updated', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']), { scope: p['scope'] ?? null });
  }

  @OnEvent('template.archived')
  async onTemplateArchived(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.archived', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']));
  }

  @OnEvent('template.unarchived')
  async onTemplateUnarchived(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.unarchived', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']));
  }

  @OnEvent('template.deleted')
  async onTemplateDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'template.deleted', asStringOrNull(p['organizationId']), 'template', asStringOrNull(p['templateId']), { scope: p['scope'] ?? null });
  }

  // ─── token_svc.* billing policy (real actor — SVC-SEC-141 CLOSED) ──────────
  // The admin-token-svc proxy now threads auditActorFields(auditActorOf(user))
  // into these emits, so this.actor(p) resolves the real acting admin instead
  // of the SYSTEM sentinel. So does the org-scoped emitter of
  // `token_svc.credit_policy.updated`, OrgTokenSvcController (svc-111-05).
  @OnEvent('token_svc.billing_plan.updated')
  async onTokenSvcBillingPlanUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.billing_plan.updated', null, 'token_billing_plan', asStringOrNull(p['key']), { key: p['key'] ?? null });
  }

  @OnEvent('token_svc.credit_policy.updated')
  async onTokenSvcCreditPolicyUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.credit_policy.updated', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']), { platformFieldsTouched: p['platformFieldsTouched'] ?? null });
  }

  @OnEvent('token_svc.enterprise_terms.updated')
  async onTokenSvcEnterpriseTermsUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.enterprise_terms.updated', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']));
  }

  @OnEvent('token_svc.enterprise_plan.ended')
  async onTokenSvcEnterprisePlanEnded(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.enterprise_plan.ended', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']));
  }

  @OnEvent('token_svc.promo_code.minted')
  async onTokenSvcPromoCodeMinted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.promo_code.minted', null, 'token_promo_code', asStringOrNull(p['code']), { code: p['code'] ?? null });
  }

  // ─── token_svc.* extended BFF proxy mutations ───────────────────────────────

  @OnEvent('token_svc.webhook_delivery.replayed')
  async onTokenSvcWebhookDeliveryReplayed(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.webhook_delivery.replayed', asStringOrNull(p['orgId']), 'token_webhook_delivery', asStringOrNull(p['deliveryId']));
  }

  @OnEvent('token_svc.webhook.tested')
  async onTokenSvcWebhookTested(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.webhook.tested', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']));
  }

  @OnEvent('token_svc.credit_metering.updated')
  async onTokenSvcCreditMeteringUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.credit_metering.updated', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']));
  }

  @OnEvent('token_svc.credit_rate_card.created')
  async onTokenSvcCreditRateCardCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.credit_rate_card.created', null, 'credit_rate_card', asStringOrNull(p['rateCardId']));
  }

  @OnEvent('token_svc.credit_rate_card.updated')
  async onTokenSvcCreditRateCardUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.credit_rate_card.updated', null, 'credit_rate_card', asStringOrNull(p['rateCardId']));
  }

  @OnEvent('token_svc.credit_rate_card.deleted')
  async onTokenSvcCreditRateCardDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.credit_rate_card.deleted', null, 'credit_rate_card', asStringOrNull(p['rateCardId']));
  }

  @OnEvent('token_svc.credit_rate_card.published')
  async onTokenSvcCreditRateCardPublished(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.credit_rate_card.published', null, 'credit_rate_card', asStringOrNull(p['rateCardId']));
  }

  @OnEvent('token_svc.credit_rate_card.retired')
  async onTokenSvcCreditRateCardRetired(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.credit_rate_card.retired', null, 'credit_rate_card', asStringOrNull(p['rateCardId']));
  }

  @OnEvent('token_svc.meter.created')
  async onTokenSvcMeterCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter.created', null, 'token_meter', asStringOrNull(p['meterId']));
  }

  @OnEvent('token_svc.meter.updated')
  async onTokenSvcMeterUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter.updated', null, 'token_meter', asStringOrNull(p['meterId']));
  }

  @OnEvent('token_svc.meter_rate_card.created')
  async onTokenSvcMeterRateCardCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter_rate_card.created', null, 'token_meter_rate_card', asStringOrNull(p['rateCardId']), { meterId: p['meterId'] ?? null });
  }

  @OnEvent('token_svc.meter_rate_card.published')
  async onTokenSvcMeterRateCardPublished(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter_rate_card.published', null, 'token_meter_rate_card', asStringOrNull(p['rateCardId']));
  }

  @OnEvent('token_svc.meter_rate_card.retired')
  async onTokenSvcMeterRateCardRetired(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter_rate_card.retired', null, 'token_meter_rate_card', asStringOrNull(p['rateCardId']));
  }

  @OnEvent('token_svc.meter_event.recorded')
  async onTokenSvcMeterEventRecorded(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter_event.recorded', asStringOrNull(p['orgId']), 'token_meter_event', asStringOrNull(p['eventId']));
  }

  @OnEvent('token_svc.meter_event.batch_recorded')
  async onTokenSvcMeterEventBatchRecorded(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter_event.batch_recorded', null, 'token_meter_event', null, { succeededCount: p['succeededCount'] ?? 0, failedCount: p['failedCount'] ?? 0 });
  }

  @OnEvent('token_svc.meter_event.voided')
  async onTokenSvcMeterEventVoided(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter_event.voided', asStringOrNull(p['orgId']), 'token_meter_event', asStringOrNull(p['eventId']));
  }

  @OnEvent('token_svc.fee_schedule.created')
  async onTokenSvcFeeScheduleCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.fee_schedule.created', asStringOrNull(p['orgId']), 'token_fee_schedule', asStringOrNull(p['feeId']));
  }

  @OnEvent('token_svc.fee_schedule.updated')
  async onTokenSvcFeeScheduleUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.fee_schedule.updated', asStringOrNull(p['orgId']), 'token_fee_schedule', asStringOrNull(p['feeId']));
  }

  @OnEvent('token_svc.fee_schedule.deleted')
  async onTokenSvcFeeScheduleDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.fee_schedule.deleted', asStringOrNull(p['orgId']), 'token_fee_schedule', asStringOrNull(p['feeId']));
  }

  @OnEvent('token_svc.meter_cap.created')
  async onTokenSvcMeterCapCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter_cap.created', asStringOrNull(p['orgId']), 'token_meter_cap', asStringOrNull(p['capId']));
  }

  @OnEvent('token_svc.meter_cap.updated')
  async onTokenSvcMeterCapUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter_cap.updated', asStringOrNull(p['orgId']), 'token_meter_cap', asStringOrNull(p['capId']));
  }

  @OnEvent('token_svc.meter_cap.deleted')
  async onTokenSvcMeterCapDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.meter_cap.deleted', asStringOrNull(p['orgId']), 'token_meter_cap', asStringOrNull(p['capId']));
  }

  @OnEvent('token_svc.plan.created')
  async onTokenSvcPlanCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.plan.created', null, 'token_plan', asStringOrNull(p['planId']));
  }

  @OnEvent('token_svc.plan.updated')
  async onTokenSvcPlanUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.plan.updated', null, 'token_plan', asStringOrNull(p['planId']));
  }

  @OnEvent('token_svc.plan.deleted')
  async onTokenSvcPlanDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.plan.deleted', null, 'token_plan', asStringOrNull(p['planId']));
  }

  @OnEvent('token_svc.feature.created')
  async onTokenSvcFeatureCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.feature.created', null, 'token_feature', asStringOrNull(p['featureId']));
  }

  @OnEvent('token_svc.feature.updated')
  async onTokenSvcFeatureUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.feature.updated', null, 'token_feature', asStringOrNull(p['featureId']));
  }

  @OnEvent('token_svc.feature.deleted')
  async onTokenSvcFeatureDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.feature.deleted', null, 'token_feature', asStringOrNull(p['featureId']));
  }

  @OnEvent('token_svc.org_plan.assigned')
  async onTokenSvcOrgPlanAssigned(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.org_plan.assigned', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']));
  }

  @OnEvent('token_svc.discount.created')
  async onTokenSvcDiscountCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.discount.created', null, 'token_discount', asStringOrNull(p['discountId']));
  }

  @OnEvent('token_svc.discount.updated')
  async onTokenSvcDiscountUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.discount.updated', null, 'token_discount', asStringOrNull(p['discountId']));
  }

  @OnEvent('token_svc.discount.deleted')
  async onTokenSvcDiscountDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.discount.deleted', null, 'token_discount', asStringOrNull(p['discountId']));
  }

  @OnEvent('token_svc.org_discount.assigned')
  async onTokenSvcOrgDiscountAssigned(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.org_discount.assigned', asStringOrNull(p['orgId']), 'token_org_discount', asStringOrNull(p['discountId']));
  }

  @OnEvent('token_svc.org_discount.updated')
  async onTokenSvcOrgDiscountUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.org_discount.updated', asStringOrNull(p['orgId']), 'token_org_discount', asStringOrNull(p['discountId']));
  }

  @OnEvent('token_svc.org_discount.revoked')
  async onTokenSvcOrgDiscountRevoked(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.org_discount.revoked', asStringOrNull(p['orgId']), 'token_org_discount', asStringOrNull(p['discountId']));
  }

  @OnEvent('token_svc.org_plan.unassigned')
  async onTokenSvcOrgPlanUnassigned(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.org_plan.unassigned', asStringOrNull(p['orgId']), 'organization', asStringOrNull(p['orgId']));
  }

  @OnEvent('token_svc.billing_target.created')
  async onTokenSvcBillingTargetCreated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.billing_target.created', asStringOrNull(p['orgId']), 'token_billing_target', asStringOrNull(p['targetId']));
  }

  @OnEvent('token_svc.billing_target.updated')
  async onTokenSvcBillingTargetUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.billing_target.updated', null, 'token_billing_target', asStringOrNull(p['targetId']));
  }

  @OnEvent('token_svc.billing_target.deleted')
  async onTokenSvcBillingTargetDeleted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.billing_target.deleted', null, 'token_billing_target', asStringOrNull(p['targetId']));
  }

  @OnEvent('token_svc.billing_target.submitted')
  async onTokenSvcBillingTargetSubmitted(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.billing_target.submitted', asStringOrNull(p['orgId']), 'token_billing_target', asStringOrNull(p['targetId']), { submissionId: p['submissionId'] ?? null });
  }

  @OnEvent('token_svc.billing_submission.replayed')
  async onTokenSvcBillingSubmissionReplayed(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.billing_submission.replayed', null, 'token_billing_submission', asStringOrNull(p['submissionId']));
  }

  @OnEvent('token_svc.ai_settings.updated')
  async onTokenSvcAiSettingsUpdated(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.ai_settings.updated', null, 'token_ai_settings', null);
  }

  @OnEvent('token_svc.ai_proposal.confirmed')
  async onTokenSvcAiProposalConfirmed(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.ai_proposal.confirmed', null, 'token_ai_proposal', asStringOrNull(p['proposalId']));
  }

  @OnEvent('token_svc.ai_proposal.cancelled')
  async onTokenSvcAiProposalCancelled(p: Record<string, unknown>): Promise<void> {
    return this.record(this.actor(p), 'token_svc.ai_proposal.cancelled', null, 'token_ai_proposal', asStringOrNull(p['proposalId']));
  }
}
