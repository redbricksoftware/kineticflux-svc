import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { CreateSecretRefDTO, FlowSecretBinding, SecretAccessActorTypeENUM, SecretAccessSourceENUM, SecretRef } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { VaultClient } from './vault.client';

@Injectable()
export class SecretRefService {
  constructor(
    @InjectRepository(SecretRef, 'read')
    private readonly readRepo: Repository<SecretRef>,
    @InjectRepository(SecretRef) private readonly repo: Repository<SecretRef>,
    @InjectRepository(FlowSecretBinding)
    private readonly bindingRepo: Repository<FlowSecretBinding>,
    private readonly vault: VaultClient,
    private readonly events: KFEventEmitterV2,
  ) {}

  async list(organizationId: string, kind?: string): Promise<SecretRef[]> {
    return this.readRepo.find({
      where: {
        organizationId,
        isActive: true,
        ...(kind ? { kind: kind as SecretRef['kind'] } : {}),
      },
      order: { name: 'ASC' },
    });
  }

  /**
   * List the user-facing names of secrets bound to a specific flow within a
   * specific organization. Returns names only — never values.
   *
   * The query joins SecretRefs to FlowSecretBindings and filters by BOTH
   * organizationId AND flowId. Filtering by only one (the langflow regression)
   * would leak variable names across orgs/flows. Distinct-on the secretRef
   * because a single secret can be bound to multiple node fields in the same
   * flow.
   *
   * Used by the Assist `list_user_variables` tool so the LLM can see what
   * credentials the user has already provided and avoid re-prompting.
   */
  async listVariableNamesForFlow(
    organizationId: string,
    flowId: string,
  ): Promise<Array<{ variableName: string; displayName: string | null; kind: string | null }>> {
    const rows = await this.readRepo
      .createQueryBuilder('sr')
      .innerJoin(
        FlowSecretBinding,
        'fsb',
        'fsb.secretRefId = sr.secretRefId',
      )
      .where('sr.organizationId = :organizationId', { organizationId })
      .andWhere('sr.isActive = TRUE')
      .andWhere('fsb.flowId = :flowId', { flowId })
      .select('sr.name', 'name')
      .addSelect('sr.kind', 'kind')
      .distinct(true)
      .orderBy('sr.name', 'ASC')
      .getRawMany<{ name: string; kind: string | null }>();
    return rows.map((r) => ({
      variableName: r.name,
      displayName: r.name,
      kind: r.kind ?? null,
    }));
  }

  async create(dto: CreateSecretRefDTO, actorUserId: string, ipAddress?: string): Promise<SecretRef> {
    const secretRefId = randomUUID();
    const vaultPath = `secret/data/orgs/${dto.organizationId}/${secretRefId}`;
    await this.vault.write(vaultPath, dto.value, {
      organizationId: dto.organizationId,
      secretRefId,
      actorType: SecretAccessActorTypeENUM.USER,
      actorId: actorUserId,
      source: SecretAccessSourceENUM.SVC,
      ipAddress,
    });
    try {
      const saved = await this.repo.save({
        secretRefId,
        organizationId: dto.organizationId,
        name: dto.name,
        kind: dto.kind,
        vaultPath,
        isActive: true,
      });
      await this.events.sendMessage('secretref.created', {
        secretRefId,
        organizationId: dto.organizationId,
      });
      return saved;
    } catch (err) {
      // Compensating delete so a Vault entry without a row doesn't linger
      await this.vault
        .delete(vaultPath, {
          organizationId: dto.organizationId,
          secretRefId,
          actorType: SecretAccessActorTypeENUM.SYSTEM,
          actorId: actorUserId,
          source: SecretAccessSourceENUM.SVC,
          ipAddress,
        })
        .catch(() => {});
      throw err;
    }
  }

  async softDelete(organizationId: string, secretRefId: string, actorUserId: string, ipAddress?: string): Promise<{ hardDeleted: boolean }> {
    const ref = await this.repo.findOne({
      where: { secretRefId, organizationId },
    });
    if (!ref) throw new NotFoundException('SecretRef not found');

    const bindingCount = await this.bindingRepo.count({
      where: { secretRefId },
    });
    if (bindingCount > 0) {
      ref.isActive = false;
      await this.repo.save(ref);
      await this.events.sendMessage('secretref.deleted', {
        secretRefId,
        organizationId,
        hardDeleted: false,
      });
      return { hardDeleted: false };
    }
    await this.vault
      .delete(ref.vaultPath, {
        organizationId,
        secretRefId,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: actorUserId,
        source: SecretAccessSourceENUM.SVC,
        ipAddress,
      })
      .catch(() => {});
    await this.repo.remove(ref);
    await this.events.sendMessage('secretref.deleted', {
      secretRefId,
      organizationId,
      hardDeleted: true,
    });
    return { hardDeleted: true };
  }
}
