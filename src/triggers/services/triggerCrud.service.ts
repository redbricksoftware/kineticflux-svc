import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  CreateTriggerDTO,
  DEFAULT_WEBHOOK_TRIGGER_CONFIG,
  Flow,
  SecretKindENUM,
  SignatureStrategyENUM,
  Trigger,
  TriggerKindENUM,
  TriggerWithSecretDTO,
  UpdateTriggerDTO,
  type WebhookTriggerConfig,
} from '@kineticflux/shared-dto';
import { randomBytes } from 'crypto';
import { DataSource, Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { SecretRefService } from '../../secretRefs/services/secretRef.service';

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
  ) {}

  async create(
    organizationId: string,
    flowId: string,
    dto: CreateTriggerDTO,
    actorUserId: string,
  ): Promise<TriggerWithSecretDTO> {
    if (dto.kind !== TriggerKindENUM.WEBHOOK) {
      throw new BadRequestException({
        code: 'UNSUPPORTED_TRIGGER_KIND',
        message: `Phase 1 only supports kind=${TriggerKindENUM.WEBHOOK}.`,
      });
    }

    const flow = await this.flowsRead.findOne({ where: { flowId, organizationId } });
    if (!flow) throw new NotFoundException(`Flow not found: ${flowId}`);

    // Reject duplicates per (flowId, vertexId). The unique index would catch
    // it but we want a clean 409 rather than a TypeORM EntityViolation.
    const existing = await this.triggersRead.findOne({
      where: { flowId, vertexId: dto.vertexId },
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
    } as WebhookTriggerConfig;

    let signingSecretRefId: string | null = null;
    let plaintext: string | null = null;
    if (config.signatureStrategy !== SignatureStrategyENUM.NONE) {
      plaintext = randomBytes(SECRET_BYTES).toString('hex');
      const ref = await this.secretRefs.create(
        {
          organizationId,
          name: `webhook-signing-${flowId}-${dto.vertexId}-${Date.now()}`,
          kind: SecretKindENUM.WEBHOOK_SECRET,
          value: plaintext,
        },
        actorUserId,
      );
      signingSecretRefId = ref.secretRefId;
    }

    const saved = await this.triggers.save(
      this.triggers.create({
        organizationId,
        flowId,
        vertexId: dto.vertexId,
        kind: TriggerKindENUM.WEBHOOK,
        name: dto.name ?? null,
        enabled: dto.enabled ?? true,
        config: config as unknown as Record<string, unknown>,
        signingSecretRefId,
      }),
    );

    await this.events.sendMessage('trigger.created', {
      triggerId: saved.triggerId,
      organizationId,
      flowId,
    });

    return this.toResponse(saved, plaintext);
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

  async update(
    organizationId: string,
    flowId: string,
    triggerId: string,
    dto: UpdateTriggerDTO,
    actorUserId: string,
  ): Promise<TriggerWithSecretDTO> {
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
      } as Record<string, unknown>;
    }

    let plaintext: string | null = null;
    if (dto.rotateSecret) {
      const cfg = row.config as unknown as WebhookTriggerConfig;
      if (cfg.signatureStrategy === SignatureStrategyENUM.NONE) {
        throw new BadRequestException({
          code: 'CANNOT_ROTATE_NONE_STRATEGY',
          message: 'Cannot rotate signing secret on a NONE strategy trigger.',
        });
      }
      plaintext = randomBytes(SECRET_BYTES).toString('hex');
      const newRef = await this.secretRefs.create(
        {
          organizationId,
          name: `webhook-signing-${flowId}-${row.vertexId}-rot-${Date.now()}`,
          kind: SecretKindENUM.WEBHOOK_SECRET,
          value: plaintext,
        },
        actorUserId,
      );
      const oldRefId = row.signingSecretRefId;
      row.signingSecretRefId = newRef.secretRefId;
      // Soft-archive the old SecretRef. Hard delete is unsafe — there could be
      // an in-flight ingress request still resolving the old SecretRef.
      if (oldRefId) {
        try {
          await this.secretRefs.softDelete(organizationId, oldRefId, actorUserId);
        } catch (err) {
          this.logger.warn(
            `Failed to soft-delete rotated SecretRef ${oldRefId}: ${(err as Error).message}`,
          );
        }
      }
    }

    const saved = await this.triggers.save(row);
    await this.events.sendMessage('trigger.updated', {
      triggerId: saved.triggerId,
      organizationId,
      flowId,
    });
    return this.toResponse(saved, plaintext);
  }

  async softDelete(organizationId: string, flowId: string, triggerId: string): Promise<void> {
    const row = await this.triggers.findOne({
      where: { triggerId, organizationId, flowId },
    });
    if (!row) throw new NotFoundException(`Trigger not found: ${triggerId}`);
    row.enabled = false;
    await this.triggers.save(row);
    await this.events.sendMessage('trigger.deleted', {
      triggerId,
      organizationId,
      flowId,
    });
  }

  private toResponse(row: Trigger, signingSecret: string | null): TriggerWithSecretDTO {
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
    };
  }
}
