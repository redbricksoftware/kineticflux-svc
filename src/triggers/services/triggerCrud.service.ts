import { isDeepStrictEqual } from 'node:util';
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  type CreateSecretRefDTO,
  compileScheduleSpec,
  CreateTriggerDTO,
  DEFAULT_SCHEDULE_TRIGGER_CONFIG,
  DEFAULT_WEBHOOK_TRIGGER_CONFIG,
  Flow,
  Organization,
  SecretKindENUM,
  SignatureStrategyENUM,
  Trigger,
  TriggerKindENUM,
  TriggerWithSecretDTO,
  UpdateTriggerDTO,
  type ScheduleTriggerConfig,
  type WebhookTriggerConfig,
} from '@kineticflux/shared-dto';
import { randomBytes } from 'node:crypto';
import { DataSource, EntityManager, QueryFailedError, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { omitUndefined } from '../../shared/omitUndefined.js';
import { flushPendingEmits, type PendingEmit } from '../../shared/events/pendingEmit.js';
import { type NewSecrets, SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { TriggerPollScheduler } from './triggerPollScheduler.service.js';
import { cronNext, isTimeZone, validateScheduleFloor } from './scheduleCron.util.js';
import {
  CONNECTOR_MANAGED_SIGNATURE_KEYS,
  CONNECTOR_WEBHOOK_TRIGGER_INDEX,
  EVENT_TYPES_KEY,
  SIGNING_SECRET_PROVEN_KEY,
  SIGNING_SECRET_SUPPLIED_KEY,
  buildConnectorWebhookSignatureConfig,
  isVendorMintedConfig,
  normalizeEventTypes,
  resolveConnectorManagedValue,
  selectsEventsOnCanvas,
} from './connectorWebhookTriggers.js';

/**
 * Switches a trigger on that the product switched off, and returns whether it did.
 * The reason counts only while the trigger is off: an older svc does not clear it.
 */
export function resumeTrigger(row: Trigger): boolean {
  if (row.enabled || !row.disabledReason) return false;
  row.enabled = true;
  row.disabledReason = null;
  return true;
}

const SECRET_BYTES = 32;

const signingKey = (vertexId: string): string => `signing:${vertexId}`;
const pollingKey = (vertexId: string): string => `polling:${vertexId}`;
const newSigningSecret = (name: string): CreateSecretRefDTO => ({ name: `${name}-${Date.now()}`, kind: SecretKindENUM.WEBHOOK_SECRET, value: randomBytes(SECRET_BYTES).toString('hex') });
const newPollingSecret = (name: string): CreateSecretRefDTO => ({ name: `${name}-${Date.now()}`, kind: SecretKindENUM.POLLING_SECRET, value: randomBytes(SECRET_BYTES).toString('hex') });

/** The `triggers` table, as the pg driver names it on a constraint violation. */
const TRIGGERS_TABLE = 'triggers';

/**
 * The per-vertex uniqueness index, as the migrated schema actually declares it
 * (InitialSchema line ~1642):
 *
 *   CREATE UNIQUE INDEX ux_triggers_flow_vertex_live
 *     ON triggers ("flowId", "vertexId") WHERE "deletedDate" IS NULL
 *
 * It is PARTIAL — a soft-deleted row does NOT reserve its vertex — which is what
 * lets softDelete() free the vertex for a fresh trigger with no schema change.
 *
 * NOTE the entity/DB drift: `Trigger` still carries
 * `@Unique('UQ_triggers_flow_vertex', ['flowId', 'vertexId'])`, a TOTAL
 * constraint that NO database has ever had (verified against the migrated test
 * DB, the fresh-migration rehearsal DB, and the synchronize-touched dev DB —
 * all three carry only the partial index). Nothing at runtime reads the
 * decorator (`synchronize: false` everywhere, `migration:generate` disabled in
 * favour of hand-authored migrations), so the drift is inert; the shared-dto
 * follow-up is to swap that decorator for the matching partial `@Index`.
 */
const UX_TRIGGERS_FLOW_VERTEX_LIVE = 'ux_triggers_flow_vertex_live';

/** What `createForVertex` hands back: the row, the one-time plaintexts, and the events its caller must flush AFTER commit. */
export interface CreateForVertexResult {
  row: Trigger;
  signingSecret: string | null;
  pollingSecret: string | null;
  events: PendingEmit[];
}

/**
 * Translate the per-vertex unique-violation into the SAME 409 the precheck
 * throws. The precheck (a separate SELECT) cannot be atomic with the INSERT, so
 * two concurrent creates for one vertex can both pass it; without this the
 * loser surfaced a raw QueryFailedError as a 500 — defeating the precheck's
 * whole stated purpose of "a clean 409 rather than a TypeORM EntityViolation".
 * Precedent: organization.service.ts's slug-conflict mapper (svc-23-F3).
 *
 * Matched on the TABLE first and the index NAME only as a fallback. The pg
 * driver reports whichever index it hit, and keying solely on a hard-coded name
 * is brittle — an int-spec against real Postgres caught exactly that. `triggers`
 * carries no unique index other than the primary key and this one, so a 23505
 * on this table IS a taken vertex.
 */
function rethrowVertexTaken(err: unknown, vertexId: string): never {
  const { code, constraint, table } = (err ?? {}) as { code?: string; constraint?: string; table?: string };
  const isVertexCollision = table === TRIGGERS_TABLE || constraint === UX_TRIGGERS_FLOW_VERTEX_LIVE;
  if (err instanceof QueryFailedError && code === '23505' && isVertexCollision) {
    throw new ConflictException({
      code: 'TRIGGER_VERTEX_TAKEN',
      message: `Vertex ${vertexId} already has a trigger.`,
    });
  }
  throw err;
}

/**
 * CRUD for Trigger rows. The webhook signing secret (when the strategy
 * requires one) is generated server-side, stored as a SecretRef in Vault,
 * and returned plaintext exactly once on create / rotation. Subsequent
 * GETs never carry the plaintext.
 *
 * Org-scoping: every method takes `organizationId` from the URL params and
 * the underlying queries filter by it. The `flow.organizationId === orgId`
 * invariant is asserted on the read side so that triggers cannot be
 * relocated across orgs by URL manipulation.
 */
@Injectable()
export class TriggerCrudService {
  private readonly logger = new Logger(TriggerCrudService.name);

  constructor(
    @InjectRepository(Trigger) private readonly triggers: Repository<Trigger>,
    @InjectRepository(Trigger, 'read') private readonly triggersRead: Repository<Trigger>,
    @InjectRepository(Flow, 'read') private readonly flowsRead: Repository<Flow>,
    private readonly secretRefs: SecretRefService,
    private readonly events: KFEventEmitterV2,
    private readonly dataSource: DataSource,
    private readonly pollScheduler: TriggerPollScheduler,
    @Optional() @InjectRepository(Organization, 'read') private readonly orgRead: Repository<Organization> | null = null,
  ) {}

  /**
   * The secrets that {@link createForVertex} creates, with a new random value each,
   * by the keys it uses. Several triggers in one transaction: require those of all
   * of them first, so that it begins again only once.
   */
  secretsForVertex(flowId: string, vertexId: string, config: WebhookTriggerConfig = DEFAULT_WEBHOOK_TRIGGER_CONFIG): Record<string, CreateSecretRefDTO> {
    if ({ ...DEFAULT_WEBHOOK_TRIGGER_CONFIG, ...config }.signatureStrategy === SignatureStrategyENUM.NONE) return {};
    // HIGH-1: a VENDOR_MINTED trigger's signing secret is generated by the
    // vendor and cannot be supplied to it. Minting our own here produced two
    // one-way generators that can never agree — every legitimate delivery
    // 401'd, and the only user-reachable workaround was the MED-2 downgrade to
    // `signatureStrategy: NONE`. So we mint NOTHING and leave
    // `signingSecretRefId` null: the strategy stays the vendor's real one, and
    // WebhookIngressService fails CLOSED on the missing secret (401 + an ERROR
    // delivery row) until an operator supplies the vendor's value through
    // `setSigningSecret`. Silently minting a useless secret would have hidden
    // the unconfigured state behind an indistinguishable SIGNATURE_INVALID.
    //
    // The POLLING key below is unaffected: it is a platform-owned credential
    // for the run-status polling API, never sent to the vendor.
    const vendorMinted = isVendorMintedConfig(config as unknown as Record<string, unknown>);
    return {
      ...(vendorMinted ? {} : { [signingKey(vertexId)]: newSigningSecret(`webhook-signing-${flowId}-${vertexId}`) }),
      [pollingKey(vertexId)]: newPollingSecret(`webhook-polling-${flowId}-${vertexId}`),
    };
  }

  /**
   * Insert a Trigger row + SecretRefs for a webhook vertex, in the caller's
   * transaction with new secrets (TriggerSyncService). Generates the plaintexts
   * server-side and returns them for one-time reveal.
   *
   * Does NOT perform the duplicate-vertex check — callers must guarantee the
   * (flowId, vertexId) is novel (TriggerSyncService loads existing rows first).
   *
   * Emits NOTHING itself: `trigger.created` comes back in `events` for the caller
   * to flush AFTER its transaction commits (see {@link PendingEmit}). The caller
   * owns the transaction, so only the caller knows when the commit happened.
   */
  async createForVertex(em: EntityManager, secrets: NewSecrets, organizationId: string, flowId: string, vertexId: string, actorUserId: string, config: WebhookTriggerConfig = DEFAULT_WEBHOOK_TRIGGER_CONFIG): Promise<CreateForVertexResult> {
    const mergedConfig: WebhookTriggerConfig = {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      ...config,
    };

    // LOW-1: bound `eventTypes` on EVERY write path, not just PATCH and the
    // flow-save path. The DTO's `@IsArray() @IsString({ each: true })` caps
    // neither array length nor element size, so an unbounded array POSTed
    // through create() would land raw in the jsonb the runner walks on every
    // delivery. Normalizing here — the single chokepoint both the REST create
    // and the flow-save create funnel through — is what keeps the three write
    // paths from disagreeing about what a stored `eventTypes` may contain.
    if (mergedConfig[EVENT_TYPES_KEY as keyof WebhookTriggerConfig] !== undefined) {
      (mergedConfig as unknown as Record<string, unknown>)[EVENT_TYPES_KEY] = normalizeEventTypes((mergedConfig as unknown as Record<string, unknown>)[EVENT_TYPES_KEY]);
    }

    // svc-35-F1: the SecretRefs are in the same transaction as the trigger, so a
    // rollback leaves none without an owner.
    const wanted = this.secretsForVertex(flowId, vertexId, mergedConfig);
    secrets.require(wanted);
    const signing = signingKey(vertexId) in wanted ? await secrets.create(signingKey(vertexId)) : null;
    const polling = pollingKey(vertexId) in wanted ? await secrets.create(pollingKey(vertexId)) : null;

    const saved = await em
      .save(Trigger, {
        organizationId,
        flowId,
        vertexId,
        kind: TriggerKindENUM.WEBHOOK,
        name: null,
        enabled: true,
        config: mergedConfig as unknown as Record<string, unknown>,
        signingSecretRefId: signing?.ref.secretRefId ?? null,
        pollingSecretRefId: polling?.ref.secretRefId ?? null,
      })
      .catch((err: unknown) => rethrowVertexTaken(err, vertexId));

    return {
      row: saved,
      signingSecret: signing?.value ?? null,
      pollingSecret: polling?.value ?? null,
      events: [
        {
          via: 'send',
          name: 'trigger.created',
          payload: { triggerId: saved.triggerId, organizationId, flowId, actorUserId },
        },
      ],
    };
  }

  /**
   * Compile a raw scheduleConfig blob into a validated ScheduleTriggerConfig and seed
   * `nextFireAt`. Throws BadRequestException with code SCHEDULE_CONFIG_INVALID or
   * SCHEDULE_INTERVAL_BELOW_FLOOR on invalid input. Public so TriggerSyncService can reuse it.
   */
  compileAndSeedSchedule(raw: Record<string, unknown> | undefined, floorSeconds: number): { config: ScheduleTriggerConfig; nextFireAt: Date } {
    const r = raw ?? {};
    const timezone = typeof r.timezone === 'string' && r.timezone.trim() ? r.timezone.trim() : 'UTC';
    const overlapPolicy = r.overlapPolicy === 'ALLOW' ? 'ALLOW' : 'SKIP';
    const priorityTier = r.priorityTier === 'HIGH' || r.priorityTier === 'LOW' ? r.priorityTier : undefined;
    const mode = r.mode === 'cron' ? 'cron' : 'structured';

    let cron: string;
    let spec: ScheduleTriggerConfig['spec'];
    if (mode === 'cron') {
      if (typeof r.cron !== 'string' || !r.cron.trim()) {
        throw new BadRequestException({ code: 'SCHEDULE_CONFIG_INVALID', message: 'mode=cron requires a cron expression.' });
      }
      cron = r.cron.trim();
    } else {
      if (typeof r.spec !== 'object' || r.spec === null) {
        throw new BadRequestException({ code: 'SCHEDULE_CONFIG_INVALID', message: 'mode=structured requires a spec.' });
      }
      try {
        spec = r.spec as ScheduleTriggerConfig['spec'];
        // TOKSVC/DTO-ARCH-011: this used to need `r.spec as never` because
        // ScheduleSpecDTO's frequency whitelist omitted 'seconds', which
        // compileScheduleSpec's ScheduleSpec parameter type includes — the
        // shapes disagreed. Now that shared-dto's ScheduleSpecDTO derives its
        // frequency type from the same ScheduleFrequency union
        // (shared-dto 32aa6ec), the cast above already gives compileScheduleSpec
        // a real ScheduleSpec, so no separate escape hatch is needed here.
        cron = compileScheduleSpec(spec!).cron;
      } catch (e) {
        throw new BadRequestException({ code: 'SCHEDULE_CONFIG_INVALID', message: (e as Error).message });
      }
    }

    let nextFireAt: Date;
    try {
      const floor = validateScheduleFloor(cron, timezone, floorSeconds);
      if (!floor.ok) {
        throw new BadRequestException({
          code: 'SCHEDULE_INTERVAL_BELOW_FLOOR',
          message: `This schedule fires every ${floor.minGapSeconds}s but your organization's minimum is ${floorSeconds}s. A platform admin can lower the minimum.`,
        });
      }
      nextFireAt = cronNext(cron, timezone, new Date());
    } catch (e) {
      if (e instanceof BadRequestException) throw e;
      // The parser speaks of an 'unhandled timestamp' then.
      if (!isTimeZone(timezone)) throw new BadRequestException({ code: 'SCHEDULE_CONFIG_INVALID', message: `'${timezone}' is not a time zone. Use a name such as America/New_York or UTC.`, zone: timezone });
      throw new BadRequestException({ code: 'SCHEDULE_CONFIG_INVALID', message: `Invalid cron/timezone: ${(e as Error).message}` });
    }

    const config: ScheduleTriggerConfig = {
      ...DEFAULT_SCHEDULE_TRIGGER_CONFIG,
      mode,
      ...(spec ? { spec } : {}),
      cron,
      timezone,
      overlapPolicy,
      ...(priorityTier ? { priorityTier } : {}),
    };
    return { config, nextFireAt };
  }

  /**
   * Insert a SCHEDULE Trigger row inside the supplied EntityManager transaction.
   * No SecretRef is created — schedule triggers carry no signing/polling secrets.
   * Public so TriggerSyncService can call this from its own transaction. Callers
   * must guarantee (flowId, vertexId) is not already taken before calling.
   *
   * Like {@link createForVertex}, emits nothing itself — `trigger.created` comes
   * back in `events` for the caller to flush after ITS commit.
   */
  async createScheduleForVertex(em: EntityManager, organizationId: string, flowId: string, vertexId: string, actorUserId: string, config: ScheduleTriggerConfig, nextFireAt: Date): Promise<{ row: Trigger; events: PendingEmit[] }> {
    const saved = await em
      .save(Trigger, {
        organizationId,
        flowId,
        vertexId,
        kind: TriggerKindENUM.SCHEDULE,
        name: null,
        enabled: true,
        config: config as unknown as Record<string, unknown>,
        signingSecretRefId: null,
        pollingSecretRefId: null,
        nextFireAt,
      })
      .catch((err: unknown) => rethrowVertexTaken(err, vertexId));

    return {
      row: saved,
      events: [
        {
          via: 'send',
          name: 'trigger.created',
          payload: { triggerId: saved.triggerId, organizationId, flowId, actorUserId },
        },
      ],
    };
  }

  async create(organizationId: string, flowId: string, dto: CreateTriggerDTO, actorUserId: string): Promise<TriggerWithSecretDTO> {
    if (dto.kind !== TriggerKindENUM.WEBHOOK && dto.kind !== TriggerKindENUM.SCHEDULE) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_TRIGGER_KIND',
        message: `Phase 1 only supports kind=${TriggerKindENUM.WEBHOOK} or kind=${TriggerKindENUM.SCHEDULE}.`,
      });
    }

    const flow = await this.flowsRead.findOne({ where: { flowId, organizationId } });
    if (!flow) throw new NotFoundException(`Flow not found: ${flowId}`);

    // Reject duplicates per (organizationId, flowId, vertexId). The partial
    // unique index would catch it but we want a clean 409 rather than a TypeORM
    // EntityViolation.  organizationId is required in every tenant-scoped
    // where clause (MissingOrgFilterGuard; org-scoping rule §3).
    //
    // WRITER, not the read replica: this is a check-then-insert, and reading the
    // replica adds replication lag on top of the inherent TOCTOU window — a
    // trigger created moments ago could be invisible here, so the precheck
    // passes and the INSERT hits the unique index instead. The writer removes
    // the lag half; `rethrowVertexTaken` on the INSERT closes the residual race
    // so the loser still gets the 409 this precheck promises, never a 500.
    //
    // Soft-deleted rows are auto-excluded (`deletedDate` is a @DeleteDateColumn),
    // which is what makes DELETE → POST on the same vertex work — see softDelete().
    const existing = await this.triggers.findOne({
      where: { organizationId, flowId, vertexId: dto.vertexId },
    });
    if (existing) {
      throw new ConflictException({
        code: 'TRIGGER_VERTEX_TAKEN',
        message: `Vertex ${dto.vertexId} already has a trigger.`,
      });
    }

    // ── SCHEDULE branch ──────────────────────────────────────────────────────
    if (dto.kind === TriggerKindENUM.SCHEDULE) {
      const org = await this.orgRead?.findOne({ where: { organizationId } });
      const floor = org?.runsMinScheduleIntervalSeconds ?? 900;
      const { config: schedConfig, nextFireAt } = this.compileAndSeedSchedule(dto.scheduleConfig as unknown as Record<string, unknown>, floor);

      // W3 (schedule half): the row and its optional name/enabled patch commit
      // ATOMICALLY. This branch used to commit the row in one transaction and
      // then patch the scalars with a separate save — the exact non-atomicity
      // already fixed on the webhook branch below. The window mattered here
      // more than there: the row is inserted enabled with a seeded nextFireAt,
      // so an `enabled: false` create was briefly live and SchedulePoller
      // (which claims on `enabled = true` and a due nextFireAt) could fire a
      // schedule the caller asked to create disabled.
      const { row: schedRow, events: schedEvents } = await this.dataSource.transaction(async (em) => {
        const created = await this.createScheduleForVertex(em, organizationId, flowId, dto.vertexId, actorUserId, schedConfig, nextFireAt);
        if (dto.name !== undefined || dto.enabled === false) {
          if (dto.name !== undefined) created.row.name = dto.name;
          if (dto.enabled !== undefined) created.row.enabled = dto.enabled;
          await em.save(Trigger, created.row);
        }
        return created;
      });

      await flushPendingEmits(this.events, schedEvents);
      return this.toResponse(schedRow, null, null);
    }
    // ── end SCHEDULE branch ──────────────────────────────────────────────────

    // `omitUndefined`, not a bare spread: `dto.config` is a
    // `WebhookTriggerConfigDTO` INSTANCE built by the global ValidationPipe, and
    // every declared property it carries is an own key — undefined for the ones
    // the client omitted. Spreading it raw overwrites the platform defaults
    // with undefined, so a create carrying a partial config stored a trigger
    // with no `signatureStrategy` at all. See {@link omitUndefined}.
    const config: WebhookTriggerConfig = {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      ...omitUndefined(dto.config ?? {}),
    };
    this.assertSigned(config);

    // W3: extend the transaction over the optional name/enabled patch so the
    // trigger row and its scalar fields are committed atomically.  A failure
    // in the patch previously left a trigger row with a mismatched name/enabled
    // state and an orphaned SecretRef in Vault.
    const {
      row,
      signingSecret: signingPlaintext,
      pollingSecret: pollingPlaintext,
      events: pending,
    } = await this.secretRefs.transactionWithNewSecrets(organizationId, this.secretsForVertex(flowId, dto.vertexId, config), actorUserId, async (em, secrets) => {
      const result = await this.createForVertex(em, secrets, organizationId, flowId, dto.vertexId, actorUserId, config);
      // Apply optional caller-supplied scalar fields inside the same transaction.
      if (dto.name !== undefined || dto.enabled === false) {
        if (dto.name !== undefined) result.row.name = dto.name;
        if (dto.enabled !== undefined) result.row.enabled = dto.enabled;
        await em.save(Trigger, result.row);
      }
      return result;
    });

    // AFTER commit: a rollback above must leave no consumer holding a
    // trigger.created for a row that never existed, and an emitter failure must
    // not be able to roll the insert back.
    await flushPendingEmits(this.events, pending);

    return this.toResponse(row, signingPlaintext, pollingPlaintext);
  }

  async list(organizationId: string, flowId: string): Promise<Trigger[]> {
    return this.triggersRead.find({
      where: { organizationId, flowId },
      order: { vertexId: 'ASC' },
    });
  }

  async findOne(organizationId: string, flowId: string, triggerId: string): Promise<Trigger> {
    const row = await this.triggersRead.findOne({
      where: { triggerId, organizationId, flowId },
    });
    if (!row) throw new NotFoundException(`Trigger not found: ${triggerId}`);
    return row;
  }

  /**
   * Look up a Trigger row by its canvas-side vertex id. Used by the
   * rotate-by-vertex endpoint so the web client doesn't have to discover the
   * triggerId before rotating. Cross-org scope leakage is impossible — the
   * where-clause includes `(organizationId, flowId, vertexId)`, missing scope
   * surfaces as 404 not 403/200.
   */
  async findByVertex(organizationId: string, flowId: string, vertexId: string): Promise<Trigger> {
    const row = await this.triggersRead.findOne({
      where: { organizationId, flowId, vertexId },
    });
    if (!row) throw new NotFoundException(`No trigger for vertex ${vertexId} in flow ${flowId}`);
    return row;
  }

  async update(organizationId: string, flowId: string, triggerId: string, dto: UpdateTriggerDTO, actorUserId: string): Promise<TriggerWithSecretDTO> {
    const where = { triggerId, organizationId, flowId };
    const found = await this.triggers.findOne({ where });
    if (!found) throw new NotFoundException(`Trigger not found: ${triggerId}`);
    // On a copy, to refuse the request before a secret is made for it.
    this.applyPatch(Object.assign(new Trigger(), found), dto);

    const rotated: Record<string, CreateSecretRefDTO> = {
      ...(dto.rotateSecret === true ? { signing: newSigningSecret(`webhook-signing-${flowId}-${found.vertexId}-rot`) } : {}),
      ...(dto.rotatePollingSecret === true ? { polling: newPollingSecret(`webhook-polling-${flowId}-${found.vertexId}-rot`) } : {}),
    };
    /** What the trigger had before. */
    const old: { signing?: string | null; polling?: string | null } = {};

    // svc-35-F1: the new SecretRef rows and the trigger row are one transaction, so
    // a failure cannot leave a SecretRef with no owning trigger.
    const saved = await this.secretRefs.transactionWithNewSecrets(organizationId, rotated, actorUserId, async (em, secrets) => {
      const row = await this.lockTrigger(em, where);
      this.applyPatch(row, dto);
      if (rotated.signing) {
        old.signing = row.signingSecretRefId;
        row.signingSecretRefId = (await secrets.create('signing')).ref.secretRefId;
      }
      if (rotated.polling) {
        old.polling = row.pollingSecretRefId;
        row.pollingSecretRefId = (await secrets.create('polling')).ref.secretRefId;
      }

      // Persist the trigger row BEFORE soft-deleting old SecretRefs. SecretRef
      // softDelete hard-DELETEs when bindingCount === 0; if the trigger row's
      // FK still points at the old ref, that DELETE trips FK RESTRICT
      // ("update or delete on table secret_refs violates RESTRICT setting of
      // foreign key constraint on table triggers"). Save first so the FK
      // points at the new ref, then archive the orphaned old refs. See bug #2.
      return em.save(Trigger, row);
    });

    if (old.signing) {
      try {
        await this.secretRefs.softDelete(organizationId, old.signing, actorUserId);
      } catch (err) {
        this.logger.warn(`Failed to soft-delete rotated signing SecretRef ${old.signing}: ${(err as Error).message}`);
      }
    }

    if (old.polling) {
      try {
        await this.secretRefs.softDelete(organizationId, old.polling, actorUserId);
      } catch (err) {
        this.logger.warn(`Failed to soft-delete rotated polling SecretRef ${old.polling}: ${(err as Error).message}`);
      }
    }

    // Post-commit emit: the trigger row (and any rotated SecretRef) is already
    // durably committed above. KFEventEmitterV2.sendMessage runs its
    // EventEmitter2 listeners SYNCHRONOUSLY, so a throwing listener would
    // otherwise surface as a failed PATCH even though the mutation persisted —
    // and a client retrying a rotation on that 5xx would mint a SECOND secret
    // and orphan the one it just rotated to. Degrade like the sibling
    // secretRefs.softDelete calls above: warn and continue, never rethrow.
    try {
      await this.events.sendMessage('trigger.updated', {
        triggerId: saved.triggerId,
        organizationId,
        flowId,
        actorUserId,
      });
    } catch (err) {
      this.logger.warn(`Failed to emit trigger.updated event for trigger ${saved.triggerId}: ${(err as Error).message}`);
    }

    // Sync POLLING trigger schedule when enabled state changes.
    if (saved.kind === TriggerKindENUM.POLLING) {
      if (saved.enabled) {
        await this.pollScheduler
          .scheduleTrigger({
            triggerId: saved.triggerId,
            organizationId,
            config: saved.config ?? {},
          })
          .catch((err: unknown) => {
            this.logger.warn('Failed to schedule poll job after update', { err, triggerId: saved.triggerId });
          });
      } else {
        await this.pollScheduler.unscheduleTrigger(saved.triggerId).catch((err: unknown) => {
          this.logger.warn('Failed to unschedule poll job after disable', { err, triggerId: saved.triggerId });
        });
      }
    }

    return this.toResponse(saved, rotated.signing?.value ?? null, rotated.polling?.value ?? null);
  }

  /**
   * The row as it is now, which nobody changes until the end of the transaction. To save one that was read
   * before would write back what a publish, the poller or another request changed meanwhile: the secret, the
   * event types, the time of the next run (svc-116-02).
   */
  private async lockTrigger(em: EntityManager, where: { triggerId: string; organizationId: string; flowId: string }): Promise<Trigger> {
    const row = await em.findOne(Trigger, { where, lock: { mode: 'pessimistic_write' } });
    if (!row) throw new NotFoundException(`Trigger not found: ${where.triggerId}`);
    return row;
  }

  /** What a PATCH changes in the row, or the refusal of it. */
  private applyPatch(row: Trigger, dto: UpdateTriggerDTO): void {
    const wasEnabled = row.enabled;
    if (dto.name !== undefined) row.name = dto.name;
    if (dto.enabled !== undefined) {
      row.enabled = dto.enabled;
      row.disabledReason = null; // now a person has decided
    }

    // Re-seed nextFireAt on the disabled → enabled transition of a SCHEDULE row.
    //
    // `nextFireAt` keeps the instant the schedule was due when it was disabled,
    // and SchedulePoller.claimAndFire fires ANY enabled row whose nextFireAt is
    // in the past (once, then advances). So a schedule paused on Monday and
    // resumed on Friday used to fire immediately on the next poller tick — a
    // surprise catch-up run at re-enable time, not at the next cron instant.
    // The poller's "fires ONCE and jumps" behavior is the intended recovery for
    // pod downtime; a deliberate user pause is not downtime.
    //
    // Best-effort: a row whose stored config has no usable cron/timezone keeps
    // its existing nextFireAt rather than failing the PATCH — the enable itself
    // is the user's request, and the poller's catch-up remains the fallback.
    if (!wasEnabled && row.enabled) this.reseedNextFireAt(row);

    // SECURITY (E2 P1): `dto.config` is a WEBHOOK-shaped config blob. Applying it
    // to a SCHEDULE trigger would overwrite the stored ScheduleTriggerConfig
    // (cron/timezone) with webhook defaults, wedging the poller. SCHEDULE config
    // edits flow through the graph re-save (TriggerSyncService reconcile), never
    // this webhook-config patch — so ignore dto.config for SCHEDULE rows.
    if (dto.config && row.kind !== TriggerKindENUM.SCHEDULE) {
      // The PATCH's actually-supplied fields. `dto.config` is a
      // `WebhookTriggerConfigDTO` instance from the global ValidationPipe, so
      // EVERY declared property is an own key — undefined for the ones the
      // client omitted — and spreading it raw over the stored blob wiped them
      // all (`{...stored, ...dto}` reads like a merge, behaves like a replace).
      // MED-4's reconcile healed the five signature keys on the next flow save
      // and nothing healed the rest: `maxBodyBytes`, `captureBody`,
      // `sessionKeyStrategy`, and — worst — the user's `eventTypes` filter,
      // whose loss silently WIDENS the trigger to fire on every vendor event.
      // See {@link omitUndefined} for the class-field mechanism.
      //
      // Stripped ONCE, before the guard, so the guard and the merge see the
      // same object: the guard already treats `undefined` as "not supplied"
      // (which is exactly why a partial PATCH sailed past it and still wiped),
      // and an explicit `null` survives the strip and is still rejected as a
      // client edit of a connector-managed field.
      const patch = omitUndefined(dto.config) as Record<string, unknown>;

      // MED-2: the override table is the authority for a connector row's
      // verification config, not the client.
      this.assertConnectorSignatureNotClientEdited(row, patch);
      this.assertEventTypesNotClientEdited(row, patch);
      row.config = {
        ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
        ...row.config,
        ...patch,
      };
      // LOW-1: `@IsArray() @IsString({ each: true })` on the DTO gives no length
      // cap, and the flow-save path bypasses class-validator entirely. Apply the
      // SAME normalizer both write paths use so the two cannot disagree about
      // what lands in the jsonb the runner walks on every delivery.
      if (patch['signatureStrategy'] !== undefined) this.assertSigned(row.config);
      if (patch[EVENT_TYPES_KEY] !== undefined) {
        row.config[EVENT_TYPES_KEY] = normalizeEventTypes(row.config[EVENT_TYPES_KEY]);
      }
    }

    // SECURITY (E2 P1): SCHEDULE triggers carry no secret. A SCHEDULE config has
    // no `signatureStrategy`, so the `=== NONE` rotate guards below never fire for
    // it — without this, a rotate request would mint an orphaned Vault SecretRef
    // and leak a signingSecret in the response. Reject rotation outright.
    if ((dto.rotateSecret === true || dto.rotatePollingSecret === true) && row.kind === TriggerKindENUM.SCHEDULE) {
      throw new BadRequestException({ error: 'cannot_rotate_schedule_trigger' });
    }

    if (dto.rotateSecret === true) {
      const cfg = row.config as unknown as WebhookTriggerConfig;
      if (cfg.signatureStrategy === SignatureStrategyENUM.NONE) {
        throw new BadRequestException({ error: 'cannot_rotate_none_strategy' });
      }
      // HIGH-1: rotating a VENDOR_MINTED trigger would replace the vendor's
      // signing secret with 32 random bytes the vendor has never seen — i.e.
      // it BREAKS a working trigger and reveals a plaintext that is useless to
      // paste anywhere. The vendor rotates on its side; the operator then
      // re-supplies via `setSigningSecret`.
      if (isVendorMintedConfig(row.config)) {
        throw new BadRequestException({ error: 'cannot_rotate_vendor_minted_secret' });
      }
    }
    if (dto.rotatePollingSecret === true) {
      const cfg = row.config as unknown as WebhookTriggerConfig;
      if (cfg.signatureStrategy === SignatureStrategyENUM.NONE) {
        throw new BadRequestException({ error: 'cannot_rotate_none_strategy' });
      }
    }
  }

  /** See the comment in {@link applyPatch}. */
  private reseedNextFireAt(row: Trigger): void {
    const { cron, timezone } = (row.config ?? {}) as Partial<ScheduleTriggerConfig>;
    if (row.kind !== TriggerKindENUM.SCHEDULE || !cron) return;
    try {
      row.nextFireAt = cronNext(cron, timezone ?? 'UTC', new Date());
    } catch (err) {
      this.logger.warn('Could not re-seed nextFireAt on schedule re-enable; leaving the stored value', {
        trigger_id: row.triggerId,
        flow_id: row.flowId,
        org_id: row.organizationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Switches a trigger on again that the product switched off. */
  async resume(row: Trigger, actorUserId: string): Promise<void> {
    const { triggerId, organizationId, flowId, disabledReason } = row;
    if (!resumeTrigger(row)) return;
    this.reseedNextFireAt(row);
    // Only if nobody decided about it meanwhile.
    const { affected } = await this.triggers.update({ triggerId, organizationId, enabled: false, disabledReason: disabledReason! }, { enabled: true, disabledReason: null, nextFireAt: row.nextFireAt });
    if (!affected) return;
    if (row.kind === TriggerKindENUM.POLLING) await this.pollScheduler.scheduleTrigger({ triggerId, organizationId, config: row.config ?? {} });
    await this.events.sendMessage('trigger.updated', { triggerId, organizationId, flowId, actorUserId });
  }

  /**
   * HIGH-1 — supply a VENDOR-MINTED signing secret.
   *
   * The ADDITIVE counterpart to server-minting, not a replacement for it.
   * Server-minting stays the default and the ONLY behavior for generic webhook
   * triggers; the langflow-style reveal-once contract is untouched.
   *
   * Accepted ONLY when the trigger's persisted `secretProvenance` is
   * `VENDOR_MINTED`, which is derived declaratively from the vendor's entry in
   * `CONNECTOR_WEBHOOK_SIGNATURE_OVERRIDES` — never from anything the caller
   * says. A PLATFORM_MINTED trigger REFUSES a supplied secret: allowing one
   * would let a user swap 32 bytes of CSPRNG output for a hand-picked weak
   * value on the generic path.
   *
   * The plaintext goes into Vault through the same `SecretRefService.create`
   * path as a minted secret (identical at-rest posture, identical phase-2
   * wrapping, identical access log), is never logged, and is never echoed —
   * the controller answers 204.
   *
   * RBAC: `FLOW_EDIT`, the same permission that already governs trigger
   * create / patch / rotate / delete on this controller (verified against
   * `TriggersAdminController`, not assumed).
   */
  async setSigningSecret(organizationId: string, flowId: string, triggerId: string, plaintext: string, actorUserId: string): Promise<void> {
    const where = { triggerId, organizationId, flowId };
    const row = await this.triggers.findOne({ where });
    if (!row) throw new NotFoundException(`Trigger not found: ${triggerId}`);

    if (row.kind === TriggerKindENUM.SCHEDULE) {
      throw new BadRequestException({ error: 'cannot_set_secret_on_schedule_trigger' });
    }

    const cfg: WebhookTriggerConfig = {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      ...(row.config as unknown as Partial<WebhookTriggerConfig>),
    };

    if (cfg.signatureStrategy === SignatureStrategyENUM.NONE) {
      throw new BadRequestException({ error: 'cannot_set_secret_for_none_strategy' });
    }

    // The refusal that keeps the generic path strong. `secretProvenance` is a
    // property of the VENDOR, reconciled from the override table on every flow
    // save — so this is not a toggle a caller can flip to unlock the path.
    //
    // ── OPERATOR-FACING: THE RECLASSIFICATION DEAD ZONE ────────────────────
    // "Reconciled on every flow save" is also this refusal's one rough edge,
    // and it is worth recognising from the outside rather than debugging from
    // scratch.
    //
    // When a vendor is newly classified VENDOR_MINTED (both Slack triggers
    // were, 2026-08-12), rows PROVISIONED BEFORE that change carry no
    // `secretProvenance` at all. Nothing rewrites them on read — the reconcile
    // runs on the flow-save path — so between the code landing and the next
    // save of that flow, such a row sits in a dead zone:
    //
    //   • it cannot verify, because svc minted a secret the vendor never saw;
    //   • it cannot be FIXED, because this refusal answers 400
    //     `trigger_secret_is_platform_minted` to the operator pasting the very
    //     secret that would fix it;
    //   • and it does not even read as "awaiting a vendor secret" in the UI or
    //     at ingress, because `awaitsVendorSecret` keys on the same absent
    //     field — so the deliveries fail as ordinary signature mismatches.
    //
    // THE FIX IS TO RE-SAVE THE FLOW ONCE. That single save stamps the
    // provenance, at which point the row reads "awaiting vendor secret" and
    // this endpoint accepts the operator's real secret.
    //
    // Deliberately NOT worked around here. Trusting a caller-supplied hint, or
    // re-deriving provenance from the override table at this call site, would
    // put a second authority on the field and reopen exactly what the refusal
    // exists to close. Pre-launch the affected population is "rows in local dev
    // DBs", so a documented one-step recovery beats a second code path.
    if (!isVendorMintedConfig(row.config)) {
      throw new BadRequestException({
        error: 'trigger_secret_is_platform_minted',
        message: "This trigger's signing secret is generated by the platform and revealed once. Use the rotate endpoint to mint a new one; a supplied secret is only accepted for vendors that mint their own.",
      });
    }

    /** What the trigger had before. */
    const old: { signing?: string | null } = {};

    // Same transaction shape as the rotate arm (svc-35-F1): the SecretRef DB
    // row and the trigger row move together, so a failure can never commit a
    // SecretRef pointing at live Vault material with no owning trigger.
    const signing = { ...newSigningSecret(`webhook-signing-${flowId}-${row.vertexId}-vendor`), value: plaintext };
    const saved = await this.secretRefs.transactionWithNewSecrets(organizationId, { signing }, actorUserId, async (em, secrets) => {
      const locked = await this.lockTrigger(em, where);
      old.signing = locked.signingSecretRefId;
      locked.signingSecretRefId = (await secrets.create('signing')).ref.secretRefId;
      // Explicit supplied-marker rather than "signingSecretRefId != null": a
      // row provisioned before HIGH-1 landed already holds a platform-minted
      // ref that provably cannot verify this vendor's signature, and must keep
      // reading as "awaiting" until a real vendor secret arrives.
      locked.config = { ...(locked.config ?? {}), [SIGNING_SECRET_SUPPLIED_KEY]: true, [SIGNING_SECRET_PROVEN_KEY]: false };
      return em.save(Trigger, locked);
    });

    // Archive the superseded ref AFTER the trigger row's FK has moved off it —
    // softDelete hard-DELETEs at bindingCount 0 and would trip FK RESTRICT
    // otherwise (same ordering rationale as the rotate arm).
    if (old.signing) {
      try {
        await this.secretRefs.softDelete(organizationId, old.signing, actorUserId);
      } catch (err) {
        this.logger.warn(`Failed to soft-delete superseded signing SecretRef ${old.signing}: ${(err as Error).message}`);
      }
    }

    // Audit-grade, value-free: ids only, never the secret or its length.
    this.logger.log('Vendor-minted webhook signing secret supplied', {
      trigger_id: saved.triggerId,
      flow_id: flowId,
      org_id: organizationId,
      user_id: actorUserId,
      vendor: cfg.vendor,
    });

    // Post-commit emit: the vendor secret is already durably stored. A throwing
    // synchronous listener must not surface as a 5xx that provokes the operator
    // to re-supply (which would mint another SecretRef). Warn and continue, same
    // degrade pattern as the sibling secretRefs.softDelete call above.
    try {
      await this.events.sendMessage('trigger.signing_secret_set', {
        triggerId: saved.triggerId,
        organizationId,
        flowId,
        actorUserId,
      });
    } catch (err) {
      this.logger.warn(`Failed to emit trigger.signing_secret_set event for trigger ${saved.triggerId}: ${(err as Error).message}`);
    }
  }

  /**
   * DELETE a trigger. A REAL soft-delete: `standardFields.deletedDate` is set,
   * so the row leaves every ordinary read (`@DeleteDateColumn` makes TypeORM
   * append `deletedDate IS NULL` to find/findOne/createQueryBuilder unless the
   * caller opts in with `withDeleted()`), and — because the schema's per-vertex
   * unique index is PARTIAL on exactly that predicate
   * ({@link UX_TRIGGERS_FLOW_VERTEX_LIVE}) — the vertex is freed for a fresh
   * trigger with no schema change required.
   *
   * WHY this changed (roulette 2-4): it used to only flip `enabled = false` and
   * keep the row fully live, which broke the endpoint's own contract three ways.
   * (1) The "deleted" trigger still came back from GET list/:id and could be
   * resurrected by `PATCH enabled=true` — after `trigger.deleted` had already
   * been announced. (2) WebhookIngressService's lookup still found it, so
   * deliveries got the 410 that means "disabled", not the 404 the endpoint
   * documents. (3) Worst: the (flowId, vertexId) uniqueness still counted the
   * row, so the natural DELETE → POST retry on the same vertex 409'd
   * TRIGGER_VERTEX_TAKEN forever, with no API to undo it.
   *
   * DESIGN — soft-delete + partial unique index, NOT hard delete and NOT revive:
   *  - Hard delete is not available: `triggers.signingSecretRefId` FKs
   *    `secret_refs` ON DELETE RESTRICT, and the delivery/audit trail references
   *    the triggerId. Retention here is deliberate, matching how `flows` handles
   *    its own deletes (FlowSoftDeleteToDeletedDate).
   *  - Reviving the tombstone on the next create would hand back the SAME
   *    triggerId, and the triggerId IS the public webhook URL
   *    (`POST /webhooks/:flowId/:triggerId`). A URL the operator deleted must
   *    stay dead; a re-created trigger gets a new id, a new URL, and a freshly
   *    minted reveal-once secret.
   *
   * `enabled = false` is written too, so a query that deliberately opts into
   * deleted rows (`withDeleted()`) still reads the row as inert.
   *
   * TriggerSyncService is consistent by construction: its `em.find(Trigger, …)`
   * is auto-filtered the same way, so if the vertex is still on the canvas the
   * next graph save simply materializes a fresh row for it — which is exactly
   * that service's stated contract for a vertex with no trigger row.
   */
  async softDelete(organizationId: string, flowId: string, triggerId: string, actorUserId: string): Promise<void> {
    const row = await this.triggers.findOne({
      where: { triggerId, organizationId, flowId },
    });
    if (!row) throw new NotFoundException(`Trigger not found: ${triggerId}`);

    await this.dataSource.transaction(async (em) => {
      // Org-scoped criteria, not a bare PK (org-filter-guard anti-pattern). Nothing else of the row, see lockTrigger.
      await em.update(Trigger, { triggerId, organizationId, flowId }, { enabled: false });
      await em.softDelete(Trigger, { triggerId, organizationId, flowId });
    });

    // Remove the repeatable poll job when a POLLING trigger is deleted.
    if (row.kind === TriggerKindENUM.POLLING) {
      await this.pollScheduler.unscheduleTrigger(triggerId).catch((err: unknown) => {
        this.logger.warn('Failed to unschedule poll job after delete', { err, triggerId });
      });
    }

    // Post-commit emit: the row is already soft-deleted in the committed tx. A
    // throwing synchronous listener must not turn a durable delete into a 5xx
    // (a retry would just re-run the delete). Warn and continue, same degrade
    // pattern as the sibling secretRefs.softDelete calls elsewhere in this file.
    try {
      await this.events.sendMessage('trigger.deleted', {
        triggerId,
        organizationId,
        flowId,
        actorUserId,
      });
    } catch (err) {
      this.logger.warn(`Failed to emit trigger.deleted event for trigger ${triggerId}: ${(err as Error).message}`);
    }
  }

  /**
   * MED-2 — a connector trigger's verification config is table-owned.
   *
   * `PATCH …/triggers/:id` is `FLOW_EDIT`, and `WebhookTriggerConfigDTO`
   * exposes `signatureStrategy` as a bare `@IsEnum`. Any org member with
   * `FLOW_EDIT` could therefore PATCH a signature-verified, internet-facing
   * connector webhook down to `signatureStrategy: NONE` — accepted
   * unauthenticated, one WARN line, run enqueued. Worse, the downgrade was
   * STICKY: the connector arm of `TriggerSyncService` never reconciled these
   * rows, so re-saving the flow did not restore it (that half is MED-4).
   *
   * The rule: for a row provisioned from `CONNECTOR_WEBHOOK_TRIGGER_INDEX`,
   * the table decides {@link CONNECTOR_MANAGED_SIGNATURE_KEYS}. A patch that
   * would CHANGE any of them is rejected outright — a 400 the caller can see,
   * rather than silent stripping that would leave them believing it applied.
   *
   * A patch that restates the authoritative value is a no-op and allowed, so
   * a client echoing back the config it just read is not gratuitously broken.
   *
   * Fail-closed on an unknown componentId: a row tagged with a componentId the
   * current runner pin no longer carries has no authority to compare against,
   * so NO signature edit is accepted for it. (Generic webhook rows carry no
   * `componentId` at all and are unaffected — their strategy still comes from
   * the canvas `requireSignature` toggle.)
   */
  private assertConnectorSignatureNotClientEdited(row: Trigger, patch: Record<string, unknown>): void {
    const componentId = (row.config as Record<string, unknown> | null)?.['componentId'];
    if (typeof componentId !== 'string' || componentId.length === 0) return; // generic webhook row

    const spec = CONNECTOR_WEBHOOK_TRIGGER_INDEX.get(componentId);
    const authoritative = spec ? buildConnectorWebhookSignatureConfig(spec) : null;

    const rejected = CONNECTOR_MANAGED_SIGNATURE_KEYS.filter((key) => {
      if (patch[key] === undefined) return false; // not supplied
      if (!authoritative) return true; // no authority → refuse every signature edit
      // `resolveConnectorManagedValue`, not a bare table lookup: a vendor the
      // table is silent about inherits the PLATFORM default (ADP's 300s
      // replayWindowSeconds), which every provisioned row actually carries. A
      // bare lookup would reject a client echoing that value back.
      return patch[key] !== resolveConnectorManagedValue(authoritative, key); // an actual change, not an echo
    });

    if (rejected.length > 0) {
      this.logger.warn('Rejected a client-driven signature-config edit on a connector-managed trigger', {
        trigger_id: row.triggerId,
        org_id: row.organizationId,
        flow_id: row.flowId,
        component_id: componentId,
        fields: rejected,
      });
      throw new BadRequestException({
        error: 'connector_trigger_signature_is_managed',
        message: `Fields [${rejected.join(', ')}] are derived from the ${componentId} connector definition and cannot be set per-trigger.`,
        fields: rejected,
      });
    }
  }

  /**
   * The published flow says which events start a run, so a filter set here would be stored and never
   * asked (svc-1006-01). Repeating the stored value is fine, as above.
   */
  private assertEventTypesNotClientEdited(row: Trigger, patch: Record<string, unknown>): void {
    if (patch[EVENT_TYPES_KEY] === undefined || !selectsEventsOnCanvas(row.config?.['componentId'])) return;
    if (isDeepStrictEqual(normalizeEventTypes(patch[EVENT_TYPES_KEY]), normalizeEventTypes(row.config[EVENT_TYPES_KEY]))) return;
    throw new BadRequestException({
      error: 'event_types_follow_the_flow',
      message: 'Select the event types in the trigger step of the flow, then publish the flow.',
    });
  }

  /**
   * D67: a webhook that takes requests of anybody is refused. What a step with "Require signature" switched
   * off gets is a key in a header, not that. A row that has it from before keeps it until somebody edits it.
   */
  private assertSigned(config: Record<string, unknown> | WebhookTriggerConfig): void {
    if ((config as Partial<WebhookTriggerConfig>).signatureStrategy !== SignatureStrategyENUM.NONE) return;
    throw new BadRequestException({
      code: 'WEBHOOK_SIGNATURE_REQUIRED',
      message: 'A webhook needs a signature or a key: anybody who knows its address could start runs otherwise.',
    });
  }

  private toResponse(row: Trigger, signingSecret: string | null, pollingSecret: string | null = null): TriggerWithSecretDTO {
    return {
      triggerId: row.triggerId,
      organizationId: row.organizationId,
      flowId: row.flowId,
      vertexId: row.vertexId,
      kind: row.kind,
      name: row.name,
      enabled: row.enabled,
      config: row.config,
      signingSecretRefId: row.signingSecretRefId,
      signingSecret,
      pollingSecret,
      pollingSecretRefId: row.pollingSecretRefId ?? null,
    };
  }
}
