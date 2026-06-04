import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { CreateTriggerDTO, DEFAULT_WEBHOOK_TRIGGER_CONFIG, Flow, SecretKindENUM, SignatureStrategyENUM, Trigger, TriggerKindENUM, TriggerWithSecretDTO, UpdateTriggerDTO, type WebhookTriggerConfig } from '@kineticflux/shared-dto';
import { randomBytes } from 'node:crypto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { TriggerPollScheduler } from './triggerPollScheduler.service.js';

const SECRET_BYTES = 32;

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
    @Optional() private readonly pollScheduler: TriggerPollScheduler | null = null,
  ) {}

  /**
   * Insert a Trigger row + SecretRef for a webhook vertex. Accepts a caller-supplied
   * EntityManager so callers (TriggerSyncService) can run this inside an existing
   * transaction. Generates plaintext server-side, persists to Vault via SecretRefService,
   * and returns the plaintext for one-time reveal.
   *
   * Does NOT perform the duplicate-vertex check — callers must guarantee the
   * (flowId, vertexId) is novel (TriggerSyncService loads existing rows first).
   */
  async createForVertex(
    em: EntityManager,
    organizationId: string,
    flowId: string,
    vertexId: string,
    actorUserId: string,
    config: WebhookTriggerConfig = DEFAULT_WEBHOOK_TRIGGER_CONFIG,
  ): Promise<{ row: Trigger; signingSecret: string | null; pollingSecret: string | null }> {
    const mergedConfig: WebhookTriggerConfig = {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      ...config,
    };

    let signingSecretRefId: string | null = null;
    let signingPlaintext: string | null = null;
    let pollingSecretRefId: string | null = null;
    let pollingPlaintext: string | null = null;

    if (mergedConfig.signatureStrategy !== SignatureStrategyENUM.NONE) {
      signingPlaintext = randomBytes(SECRET_BYTES).toString('hex');
      const signingRef = await this.secretRefs.create(
        organizationId,
        {
          name: `webhook-signing-${flowId}-${vertexId}-${Date.now()}`,
          kind: SecretKindENUM.WEBHOOK_SECRET,
          value: signingPlaintext,
        },
        actorUserId,
      );
      signingSecretRefId = signingRef.secretRefId;

      pollingPlaintext = randomBytes(SECRET_BYTES).toString('hex');
      const pollingRef = await this.secretRefs.create(
        organizationId,
        {
          name: `webhook-polling-${flowId}-${vertexId}-${Date.now()}`,
          kind: SecretKindENUM.POLLING_SECRET,
          value: pollingPlaintext,
        },
        actorUserId,
      );
      pollingSecretRefId = pollingRef.secretRefId;
    }

    const saved = await em.save(Trigger, {
      organizationId,
      flowId,
      vertexId,
      kind: TriggerKindENUM.WEBHOOK,
      name: null,
      enabled: true,
      config: mergedConfig as unknown as Record<string, unknown>,
      signingSecretRefId,
      pollingSecretRefId,
    });

    await this.events.sendMessage('trigger.created', {
      triggerId: saved.triggerId,
      organizationId,
      flowId,
      actorUserId,
    });

    return { row: saved, signingSecret: signingPlaintext, pollingSecret: pollingPlaintext };
  }

  async create(organizationId: string, flowId: string, dto: CreateTriggerDTO, actorUserId: string): Promise<TriggerWithSecretDTO> {
    if (dto.kind !== TriggerKindENUM.WEBHOOK) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_TRIGGER_KIND',
        message: `Phase 1 only supports kind=${TriggerKindENUM.WEBHOOK}.`,
      });
    }

    const flow = await this.flowsRead.findOne({ where: { flowId, organizationId } });
    if (!flow) throw new NotFoundException(`Flow not found: ${flowId}`);

    // Reject duplicates per (organizationId, flowId, vertexId). The unique
    // index would catch it but we want a clean 409 rather than a TypeORM
    // EntityViolation.  organizationId is required in every tenant-scoped
    // where clause (MissingOrgFilterGuard; org-scoping rule §3).
    const existing = await this.triggersRead.findOne({
      where: { organizationId, flowId, vertexId: dto.vertexId },
    });
    if (existing) {
      throw new ConflictException({
        code: 'TRIGGER_VERTEX_TAKEN',
        message: `Vertex ${dto.vertexId} already has a trigger.`,
      });
    }

    const config: WebhookTriggerConfig = {
      ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
      ...(dto.config ?? {}),
    };

    // W3: extend the transaction over the optional name/enabled patch so the
    // trigger row and its scalar fields are committed atomically.  A failure
    // in the patch previously left a trigger row with a mismatched name/enabled
    // state and an orphaned SecretRef in Vault.
    const {
      row,
      signingSecret: signingPlaintext,
      pollingSecret: pollingPlaintext,
    } = await this.dataSource.transaction(async (em) => {
      const result = await this.createForVertex(em, organizationId, flowId, dto.vertexId, actorUserId, config);
      // Apply optional caller-supplied scalar fields inside the same transaction.
      if (dto.name !== undefined || dto.enabled === false) {
        if (dto.name !== undefined) result.row.name = dto.name;
        if (dto.enabled !== undefined) result.row.enabled = dto.enabled;
        await em.save(Trigger, result.row);
      }
      return result;
    });

    // Schedule repeatable poll job if this is an enabled POLLING trigger.
    if (row.kind === TriggerKindENUM.POLLING && row.enabled && this.pollScheduler) {
      await this.pollScheduler
        .scheduleTrigger({
          triggerId: row.triggerId,
          organizationId,
          config: row.config ?? {},
        })
        .catch((err: unknown) => {
          this.logger.warn('Failed to schedule poll job after create — will reconcile on next boot', { err, triggerId: row.triggerId });
        });
    }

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
    const row = await this.triggers.findOne({
      where: { triggerId, organizationId, flowId },
    });
    if (!row) throw new NotFoundException(`Trigger not found: ${triggerId}`);

    if (dto.name !== undefined) row.name = dto.name;
    if (dto.enabled !== undefined) row.enabled = dto.enabled;
    if (dto.config) {
      row.config = {
        ...DEFAULT_WEBHOOK_TRIGGER_CONFIG,
        ...row.config,
        ...dto.config,
      };
    }

    let signingPlaintextOut: string | null = null;
    let pollingPlaintextOut: string | null = null;
    let oldSigningRefId: string | null = null;
    let oldPollingRefId: string | null = null;

    if (dto.rotateSecret === true) {
      const cfg = row.config as unknown as WebhookTriggerConfig;
      if (cfg.signatureStrategy === SignatureStrategyENUM.NONE) {
        throw new BadRequestException({ error: 'cannot_rotate_none_strategy' });
      }
      const newPlaintext = randomBytes(SECRET_BYTES).toString('hex');
      const newRef = await this.secretRefs.create(
        organizationId,
        {
          name: `webhook-signing-${flowId}-${row.vertexId}-rot-${Date.now()}`,
          kind: SecretKindENUM.WEBHOOK_SECRET,
          value: newPlaintext,
        },
        actorUserId,
      );
      oldSigningRefId = row.signingSecretRefId;
      row.signingSecretRefId = newRef.secretRefId;
      signingPlaintextOut = newPlaintext;
    }

    if (dto.rotatePollingSecret === true) {
      const cfg = row.config as unknown as WebhookTriggerConfig;
      if (cfg.signatureStrategy === SignatureStrategyENUM.NONE) {
        throw new BadRequestException({ error: 'cannot_rotate_none_strategy' });
      }
      const newPlaintext = randomBytes(SECRET_BYTES).toString('hex');
      const newRef = await this.secretRefs.create(
        organizationId,
        {
          name: `webhook-polling-${flowId}-${row.vertexId}-rot-${Date.now()}`,
          kind: SecretKindENUM.POLLING_SECRET,
          value: newPlaintext,
        },
        actorUserId,
      );
      oldPollingRefId = row.pollingSecretRefId;
      row.pollingSecretRefId = newRef.secretRefId;
      pollingPlaintextOut = newPlaintext;
    }

    // Persist the trigger row BEFORE soft-deleting old SecretRefs. SecretRef
    // softDelete hard-DELETEs when bindingCount === 0; if the trigger row's
    // FK still points at the old ref, that DELETE trips FK RESTRICT
    // ("update or delete on table secret_refs violates RESTRICT setting of
    // foreign key constraint on table triggers"). Save first so the FK
    // points at the new ref, then archive the orphaned old refs. See bug #2.
    const saved = await this.triggers.save(row);

    if (oldSigningRefId) {
      try {
        await this.secretRefs.softDelete(organizationId, oldSigningRefId, actorUserId);
      } catch (err) {
        this.logger.warn(`Failed to soft-delete rotated signing SecretRef ${oldSigningRefId}: ${(err as Error).message}`);
      }
    }

    if (oldPollingRefId) {
      try {
        await this.secretRefs.softDelete(organizationId, oldPollingRefId, actorUserId);
      } catch (err) {
        this.logger.warn(`Failed to soft-delete rotated polling SecretRef ${oldPollingRefId}: ${(err as Error).message}`);
      }
    }

    await this.events.sendMessage('trigger.updated', {
      triggerId: saved.triggerId,
      organizationId,
      flowId,
      actorUserId,
    });

    // Sync POLLING trigger schedule when enabled state changes.
    if (saved.kind === TriggerKindENUM.POLLING && this.pollScheduler) {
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

    return this.toResponse(saved, signingPlaintextOut, pollingPlaintextOut);
  }

  async softDelete(organizationId: string, flowId: string, triggerId: string, actorUserId: string): Promise<void> {
    const row = await this.triggers.findOne({
      where: { triggerId, organizationId, flowId },
    });
    if (!row) throw new NotFoundException(`Trigger not found: ${triggerId}`);
    row.enabled = false;
    await this.triggers.save(row);

    // Remove the repeatable poll job when a POLLING trigger is deleted.
    if (row.kind === TriggerKindENUM.POLLING && this.pollScheduler) {
      await this.pollScheduler.unscheduleTrigger(triggerId).catch((err: unknown) => {
        this.logger.warn('Failed to unschedule poll job after delete', { err, triggerId });
      });
    }

    await this.events.sendMessage('trigger.deleted', {
      triggerId,
      organizationId,
      flowId,
      actorUserId,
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
