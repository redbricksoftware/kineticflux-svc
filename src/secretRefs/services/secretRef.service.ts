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
