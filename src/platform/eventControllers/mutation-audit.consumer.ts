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
      // flowVersionId (DTO-ARCH-002): bindings are version-scoped, so the audit
      // row must say WHICH version's binding set changed — a draft-only change
      // and a published-version change are materially different events.
      metadata: { secretRefId: p['secretRefId'] ?? null, nodeId: p['nodeId'] ?? null, fieldPath: p['fieldPath'] ?? null, flowVersionId: p['flowVersionId'] ?? null },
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
      // flowVersionId (DTO-ARCH-002): bindings are version-scoped, so the audit
      // row must say WHICH version's binding set changed — a draft-only change
      // and a published-version change are materially different events.
      metadata: { secretRefId: p['secretRefId'] ?? null, nodeId: p['nodeId'] ?? null, fieldPath: p['fieldPath'] ?? null, flowVersionId: p['flowVersionId'] ?? null },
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
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'connector_app.updated',
      targetOrgId: null,
      targetResourceType: 'connector_app',
      // The vendor slug is the row's natural key — `/^[a-z0-9][a-z0-9_-]{0,63}$/`,
      // well inside the column's 128 chars.
      targetResourceId: asStringOrNull(p['vendor']),
      metadata: { changedFields: asStringArrayOrNull(p['changedFields']) },
    });
  }

  @OnEvent('connector_app.deleted')
  async onConnectorAppDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'connector_app.deleted',
      targetOrgId: null,
      targetResourceType: 'connector_app',
      targetResourceId: asStringOrNull(p['vendor']),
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
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'trigger.signing_secret_set',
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

  @OnEvent('run.single_vertex_enqueued')
  async onRunSingleVertexEnqueued(p: Record<string, unknown>): Promise<void> {
    // Audited like its run.enqueued / run.partial_enqueued siblings rather than
    // skip-listed: a single-vertex test run is interactive and user-initiated
    // (the editor's "test this node"), and it really executes the component —
    // outbound HTTP, LLM spend, connector side effects. Exactly the kind of
    // action the platform audit trail exists to record.
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'run.single_vertex_enqueued',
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

  // ─── artifact.files_left ────────────────────────────────────────────────────

  /**
   * Files in a bucket of the customer that svc could not delete before it dropped its last
   * record of them, because their connection was deleted. One event for each destination in
   * a partition, so this is the only place that still names them. (svc-945-01)
   */
  @OnEvent('artifact.files_left')
  async onArtifactFilesLeft(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'artifact.files_left',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'connector_instance',
      targetResourceId: asStringOrNull(p['connectorInstanceId']),
      metadata: { bucket: p['bucket'] ?? null, endpoint: p['endpoint'] ?? null, files: p['files'] ?? null, bucketKeys: asStringArrayOrNull(p['bucketKeys']), partition: p['partition'] ?? null },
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
      metadata: { periodKey: p['periodKey'] ?? null, thresholdKind: p['thresholdKind'] ?? null, spentCredits: p['spentCredits'] ?? null, allotmentCredits: p['allotmentCredits'] ?? null },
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
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.org.created',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: { name: p['name'] ?? null },
    });
  }

  @OnEvent('token_svc.org.updated')
  async onTokenSvcOrgUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.org.updated',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: null,
    });
  }

  @OnEvent('token_svc.api_key.issued')
  async onTokenSvcApiKeyIssued(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.api_key.issued',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'token_api_key',
      targetResourceId: asStringOrNull(p['keyId']),
      metadata: { keyPrefix: p['keyPrefix'] ?? null },
    });
  }

  @OnEvent('token_svc.api_key.revoked')
  async onTokenSvcApiKeyRevoked(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.api_key.revoked',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'token_api_key',
      targetResourceId: asStringOrNull(p['keyId']),
      metadata: null,
    });
  }

  @OnEvent('token_svc.webhooks.updated')
  async onTokenSvcWebhooksUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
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
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.llm.created',
      targetOrgId: null,
      targetResourceType: 'token_llm',
      targetResourceId: asStringOrNull(p['llmId']),
      metadata: { slug: p['slug'] ?? null },
    });
  }

  @OnEvent('token_svc.model.created')
  async onTokenSvcModelCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.model.created',
      targetOrgId: null,
      targetResourceType: 'token_model',
      targetResourceId: asStringOrNull(p['modelId']),
      metadata: { llmId: p['llmId'] ?? null, slug: p['slug'] ?? null },
    });
  }

  @OnEvent('token_svc.model_price.set')
  async onTokenSvcModelPriceSet(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.model_price.set',
      targetOrgId: null,
      targetResourceType: 'token_model',
      targetResourceId: asStringOrNull(p['modelId']),
      metadata: { priceId: p['priceId'] ?? null },
    });
  }

  @OnEvent('token_svc.billing_export.triggered')
  async onTokenSvcBillingExportTriggered(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.billing_export.triggered',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: { period: p['period'] ?? null, runId: p['runId'] ?? null },
    });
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
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.credit_grant.created',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'credit_grant',
      targetResourceId: asStringOrNull(p['grantId']),
      metadata: { amountCredits: p['amountCredits'] ?? null },
    });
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
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.credit_peg.set',
      targetOrgId: null,
      targetResourceType: 'credit_peg',
      targetResourceId: asStringOrNull(p['pegId']),
      metadata: { creditValueMicroCents: p['creditValueMicroCents'] ?? null, effectiveFrom: p['effectiveFrom'] ?? null },
    });
  }

  @OnEvent('token_svc.tier_rate.created')
  async onTokenSvcTierRateCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.tier_rate.created',
      targetOrgId: null,
      targetResourceType: 'tier_credit_rate',
      targetResourceId: asStringOrNull(p['rateId']),
      metadata: { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null },
    });
  }

  @OnEvent('token_svc.tier_rate.draft_updated')
  async onTokenSvcTierRateDraftUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.tier_rate.draft_updated',
      targetOrgId: null,
      targetResourceType: 'tier_credit_rate',
      targetResourceId: asStringOrNull(p['rateId']),
      metadata: { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null, fields: p['fields'] ?? null },
    });
  }

  @OnEvent('token_svc.tier_rate.draft_deleted')
  async onTokenSvcTierRateDraftDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.tier_rate.draft_deleted',
      targetOrgId: null,
      targetResourceType: 'tier_credit_rate',
      targetResourceId: asStringOrNull(p['rateId']),
      metadata: { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null },
    });
  }

  @OnEvent('token_svc.tier_rate.published')
  async onTokenSvcTierRatePublished(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.tier_rate.published',
      targetOrgId: null,
      targetResourceType: 'tier_credit_rate',
      targetResourceId: asStringOrNull(p['rateId']),
      metadata: { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null, blendedMarginBps: p['blendedMarginBps'] ?? null },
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
      // SVC-BUG-012: route both values through asStringOrNull (like every other handler)
      // so a non-string orgId can't slip past the guard via the `as string` cast and hit
      // a UUID column, whose DB error would be swallowed by write() and drop the audit row.
      targetOrgId: asStringOrNull(p['orgId']) ?? asStringOrNull(p['organizationId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']) ?? asStringOrNull(p['organizationId']),
      metadata: { from: p['from'] ?? null, to: p['to'] ?? null },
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
    const { actorUserId, actorRole } = this.actor(p);
    const orgId = asStringOrNull(p['organizationId']) ?? asStringOrNull(p['orgId']);
    await this.write({
      actorUserId,
      actorRole,
      action: 'assist.byo_policy.changed',
      targetOrgId: orgId,
      targetResourceType: 'organization',
      targetResourceId: orgId,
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
    const { actorUserId, actorRole } = this.actorStrict(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'oauth.consent.revoked',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'oauth_consent',
      targetResourceId: asStringOrNull(p['consentGrantId']),
      metadata: { userId: p['userId'] ?? null, clientId: p['clientId'] ?? null, mcpServerId: p['mcpServerId'] ?? null },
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
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'membership.grant_blocked',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'role_membership',
      targetResourceId: asStringOrNull(p['targetUserId']),
      metadata: {
        attemptedRoleENUM: p['attemptedRoleENUM'] ?? null,
        operation: p['operation'] ?? null,
        blockedPermissions: p['blockedPermissions'] ?? null,
        reason: p['reason'] ?? null,
        roleMembershipId: p['roleMembershipId'] ?? null,
      },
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
    const { actorUserId, actorRole } = this.actorStrict(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'platform_setting.updated',
      targetOrgId: null,
      targetResourceType: 'platform_setting',
      targetResourceId: asStringOrNull(p['key']),
      metadata: { oldValue: p['oldValue'] ?? null, newValue: p['newValue'] ?? null },
    });
  }

  // ─── user.platform_role.* (SVC-SEC-134 — highest-privilege grants) ───────────

  @OnEvent('user.platform_role.granted')
  async onUserPlatformRoleGranted(p: Record<string, unknown>): Promise<void> {
    // actorStrict: `userId` here is the GRANTEE (target), not the granting admin.
    const { actorUserId, actorRole } = this.actorStrict(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'user.platform_role.granted',
      targetOrgId: null,
      targetResourceType: 'user',
      targetResourceId: asStringOrNull(p['userId']),
      metadata: { roleENUM: p['roleENUM'] ?? null, roleMembershipId: p['roleMembershipId'] ?? null },
    });
  }

  @OnEvent('user.platform_role.revoked')
  async onUserPlatformRoleRevoked(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actorStrict(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'user.platform_role.revoked',
      targetOrgId: null,
      targetResourceType: 'user',
      targetResourceId: asStringOrNull(p['userId']),
      metadata: { roleMembershipId: p['roleMembershipId'] ?? null, roleId: p['roleId'] ?? null },
    });
  }

  // ─── role.* (SVC-SEC-134 — RBAC edits) ───────────────────────────────────────

  @OnEvent('role.created')
  async onRoleCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'role.created',
      targetOrgId: null,
      targetResourceType: 'role',
      targetResourceId: asStringOrNull(p['roleId']),
      metadata: { name: p['name'] ?? null },
    });
  }

  @OnEvent('role.updated')
  async onRoleUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'role.updated',
      targetOrgId: null,
      targetResourceType: 'role',
      targetResourceId: asStringOrNull(p['roleId']),
      metadata: { name: p['name'] ?? null, description: p['description'] ?? null },
    });
  }

  @OnEvent('role.deleted')
  async onRoleDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'role.deleted',
      targetOrgId: null,
      targetResourceType: 'role',
      targetResourceId: asStringOrNull(p['roleId']),
      metadata: null,
    });
  }

  @OnEvent('role.permissions.updated')
  async onRolePermissionsUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'role.permissions.updated',
      targetOrgId: null,
      targetResourceType: 'role',
      targetResourceId: asStringOrNull(p['roleId']),
      metadata: { permissionIds: p['permissionIds'] ?? null },
    });
  }

  // ─── user.* (admin user management) ──────────────────────────────────────────

  @OnEvent('user.created')
  async onUserCreated(p: Record<string, unknown>): Promise<void> {
    // actorStrict: `userId` is the newly-created user (target), not the admin.
    const { actorUserId, actorRole } = this.actorStrict(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'user.created',
      targetOrgId: null,
      targetResourceType: 'user',
      targetResourceId: asStringOrNull(p['userId']),
      metadata: { emailOrUserName: p['emailOrUserName'] ?? null, mustChangePassword: p['mustChangePassword'] ?? null },
    });
  }

  @OnEvent('user.set_password_link.sent')
  async onUserSetPasswordLinkSent(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actorStrict(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'user.set_password_link.sent',
      targetOrgId: null,
      targetResourceType: 'user',
      targetResourceId: asStringOrNull(p['userId']),
      metadata: { setPasswordLinkSent: p['setPasswordLinkSent'] ?? null },
    });
  }

  @OnEvent('user.updated')
  async onUserUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actorStrict(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'user.updated',
      targetOrgId: null,
      targetResourceType: 'user',
      targetResourceId: asStringOrNull(p['userId']),
      metadata: { isAccountActive: p['isAccountActive'] ?? null },
    });
  }

  // ─── organization.* (platform-admin org lifecycle) ───────────────────────────

  @OnEvent('organization.created')
  async onOrganizationCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'organization.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['organizationId']),
      metadata: { name: p['name'] ?? null, slug: p['slug'] ?? null },
    });
  }

  // SVC-SEC-052: cross-org run-settings patch (updatedByUserId threaded).
  @OnEvent('organization.run_settings_updated')
  async onOrganizationRunSettingsUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'organization.run_settings_updated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['organizationId']),
      metadata: { runsMinScheduleIntervalSeconds: p['runsMinScheduleIntervalSeconds'] ?? null },
    });
  }

  // ─── flow (platform-admin / retention) ───────────────────────────────────────

  /** Retention cron hard-delete — no interactive actor (SYSTEM). */
  @OnEvent('flow.hard_deleted')
  async onFlowHardDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.hard_deleted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: { deletedAt: p['deletedAt'] ?? null, retentionDays: p['retentionDays'] ?? null },
    });
  }

  // SVC-SEC-051: cross-org platform flow restore (restoredByUserId threaded).
  @OnEvent('flow.restored')
  async onFlowRestored(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'flow.restored',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'flow',
      targetResourceId: asStringOrNull(p['flowId']),
      metadata: null,
    });
  }

  // ─── tier_registry.* (platform-admin tier authoring) ─────────────────────────

  @OnEvent('tier_registry.draft_created')
  async onTierRegistryDraftCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'tier_registry.draft_created',
      targetOrgId: null,
      targetResourceType: 'tier_registry',
      targetResourceId: asStringOrNull(p['id']),
      metadata: { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null },
    });
  }

  @OnEvent('tier_registry.draft_updated')
  async onTierRegistryDraftUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'tier_registry.draft_updated',
      targetOrgId: null,
      targetResourceType: 'tier_registry',
      targetResourceId: asStringOrNull(p['id']),
      metadata: { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null, fields: p['fields'] ?? null },
    });
  }

  @OnEvent('tier_registry.draft_deleted')
  async onTierRegistryDraftDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'tier_registry.draft_deleted',
      targetOrgId: null,
      targetResourceType: 'tier_registry',
      targetResourceId: asStringOrNull(p['id']),
      metadata: { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null },
    });
  }

  @OnEvent('tier_registry.published')
  async onTierRegistryPublished(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'tier_registry.published',
      targetOrgId: null,
      targetResourceType: 'tier_registry',
      targetResourceId: asStringOrNull(p['id']),
      metadata: { tierKey: p['tierKey'] ?? null, version: p['version'] ?? null },
    });
  }

  @OnEvent('tier_registry.model_capabilities.updated')
  async onTierRegistryModelCapabilitiesUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'tier_registry.model_capabilities.updated',
      targetOrgId: null,
      targetResourceType: 'tier_registry',
      targetResourceId: null,
      metadata: { provider: p['provider'] ?? null, modelSlug: p['modelSlug'] ?? null },
    });
  }

  // ─── agent.* (actor nested under `actor.userId`) ─────────────────────────────

  @OnEvent('agent.created')
  async onAgentCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: null,
    });
  }

  @OnEvent('agent.deleted')
  async onAgentDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.deleted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: null,
    });
  }

  /** Unauthenticated agent self-registration — no user actor (SYSTEM). */
  @OnEvent('agent.registered')
  async onAgentRegistered(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.registered',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: { sourceIp: p['sourceIp'] ?? null, ...(p['keyFingerprint'] === undefined ? {} : { keyFingerprint: p['keyFingerprint'] }) },
    });
  }

  @OnEvent('agent.registration_token_regenerated')
  async onAgentRegistrationTokenRegenerated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.registration_token_regenerated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: null,
    });
  }

  @OnEvent('agent.revoked')
  async onAgentRevoked(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.revoked',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: null,
    });
  }

  @OnEvent('agent.enrolment_code_created')
  async onAgentEnrolmentCodeCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.enrolment_code_created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: null,
    });
  }

  @OnEvent('agent.key_enrolled')
  async onAgentKeyEnrolled(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.key_enrolled',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: { keyFingerprint: p['keyFingerprint'] ?? null },
    });
  }

  @OnEvent('agent.key_removed')
  async onAgentKeyRemoved(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.key_removed',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: { keyFingerprint: p['keyFingerprint'] ?? null },
    });
  }

  @OnEvent('agent.secret_delivery_changed')
  async onAgentSecretDeliveryChanged(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.secret_delivery_changed',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['organizationId']),
      metadata: { enabled: p['enabled'] === true },
    });
  }

  @OnEvent('agent.secrets_refused')
  async onAgentSecretsRefused(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.secrets_refused',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: { count: p['count'] ?? null, code: p['code'] ?? null },
    });
  }

  @OnEvent('agent.sessionrotated')
  async onAgentSessionRotated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'agent.sessionrotated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'agent',
      targetResourceId: asStringOrNull(p['agentId']),
      metadata: null,
    });
  }

  // ─── template.* (SVC-SEC-168 — cross-org moderation + lifecycle) ─────────────

  @OnEvent('template.approved')
  async onTemplateApproved(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.approved',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: null,
    });
  }

  @OnEvent('template.rejected')
  async onTemplateRejected(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.rejected',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: { reason: p['reason'] ?? null },
    });
  }

  @OnEvent('template.suspended')
  async onTemplateSuspended(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.suspended',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: { trigger: p['trigger'] ?? null },
    });
  }

  @OnEvent('template.reinstated')
  async onTemplateReinstated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.reinstated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: null,
    });
  }

  /** Community publish trigger — payload carries no actor (SYSTEM). */
  @OnEvent('template.community_published')
  async onTemplateCommunityPublished(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.community_published',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: { mode: p['mode'] ?? null },
    });
  }

  @OnEvent('template.created')
  async onTemplateCreated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.created',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: { scope: p['scope'] ?? null, name: p['name'] ?? null },
    });
  }

  @OnEvent('template.updated')
  async onTemplateUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.updated',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: { scope: p['scope'] ?? null },
    });
  }

  @OnEvent('template.archived')
  async onTemplateArchived(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.archived',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: null,
    });
  }

  @OnEvent('template.unarchived')
  async onTemplateUnarchived(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.unarchived',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: null,
    });
  }

  @OnEvent('template.deleted')
  async onTemplateDeleted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'template.deleted',
      targetOrgId: asStringOrNull(p['organizationId']),
      targetResourceType: 'template',
      targetResourceId: asStringOrNull(p['templateId']),
      metadata: { scope: p['scope'] ?? null },
    });
  }

  // ─── token_svc.* billing policy (real actor — SVC-SEC-141 CLOSED) ──────────
  // The admin-token-svc proxy now threads auditActorFields(auditActorOf(user))
  // into these emits, so this.actor(p) resolves the real acting admin instead
  // of the SYSTEM sentinel. So does the org-scoped emitter of
  // `token_svc.credit_policy.updated`, OrgTokenSvcController (svc-111-05).
  @OnEvent('token_svc.billing_plan.updated')
  async onTokenSvcBillingPlanUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.billing_plan.updated',
      targetOrgId: null,
      targetResourceType: 'token_billing_plan',
      targetResourceId: asStringOrNull(p['key']),
      metadata: { key: p['key'] ?? null },
    });
  }

  @OnEvent('token_svc.credit_policy.updated')
  async onTokenSvcCreditPolicyUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.credit_policy.updated',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: { platformFieldsTouched: p['platformFieldsTouched'] ?? null },
    });
  }

  @OnEvent('token_svc.enterprise_terms.updated')
  async onTokenSvcEnterpriseTermsUpdated(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.enterprise_terms.updated',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: null,
    });
  }

  @OnEvent('token_svc.enterprise_plan.ended')
  async onTokenSvcEnterprisePlanEnded(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.enterprise_plan.ended',
      targetOrgId: asStringOrNull(p['orgId']),
      targetResourceType: 'organization',
      targetResourceId: asStringOrNull(p['orgId']),
      metadata: null,
    });
  }

  @OnEvent('token_svc.promo_code.minted')
  async onTokenSvcPromoCodeMinted(p: Record<string, unknown>): Promise<void> {
    const { actorUserId, actorRole } = this.actor(p);
    await this.write({
      actorUserId,
      actorRole,
      action: 'token_svc.promo_code.minted',
      targetOrgId: null,
      targetResourceType: 'token_promo_code',
      targetResourceId: asStringOrNull(p['code']),
      metadata: { code: p['code'] ?? null },
    });
  }
}
