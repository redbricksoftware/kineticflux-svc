import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import { AssistModeENUM, AssistOrgConfig, AssistPlatformConfig, AssistProviderENUM, Organization, PermissionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM, SecretRef, UpdateAssistPlatformConfigDTO } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { VaultClient } from '../../secretRefs/services/vault.client';
import { ASSIST_CONFIG_EVENTS } from '../events/assist-config.events';

export type ResolvedAssistConfig =
  | { status: 'DISABLED' }
  | { status: 'NOT_CONFIGURED'; reason: 'platform_key_not_set' | 'org_key_not_set' }
  | { status: 'OK'; provider: AssistProviderENUM; modelId: string; apiKey: string };

const MODE_RANK: Record<AssistModeENUM, number> = {
  [AssistModeENUM.DISABLED]: 0,
  [AssistModeENUM.ORG_KEY]: 1,
  [AssistModeENUM.PLATFORM_KEY]: 2,
};

@Injectable()
export class AssistConfigService {
  constructor(
    @InjectRepository(AssistPlatformConfig) private readonly platformRepo: Repository<AssistPlatformConfig>,
    @InjectRepository(AssistPlatformConfig, 'read') private readonly platformRepoRead: Repository<AssistPlatformConfig>,
    @InjectRepository(AssistOrgConfig) private readonly orgRepo: Repository<AssistOrgConfig>,
    @InjectRepository(AssistOrgConfig, 'read') private readonly orgRepoRead: Repository<AssistOrgConfig>,
    @InjectRepository(Organization, 'read') private readonly organizationRepoRead: Repository<Organization>,
    private readonly events: KFEventEmitterV2,
    private readonly vault: VaultClient,
    @InjectRepository(SecretRef, 'read') private readonly secretRefRepoRead: Repository<SecretRef>,
  ) {}

  validateModeTransition(actorPermissions: PermissionENUM[], from: AssistModeENUM, to: AssistModeENUM): void {
    if (from === to) return;
    if (actorPermissions.includes(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)) return;
    if (MODE_RANK[to] > MODE_RANK[from]) {
      throw new ForbiddenException(`Org admins cannot transition assistMode from ${from} to ${to}; only platform admins can.`);
    }
  }

  async updatePlatformConfig(
    actorUserId: string,
    actorPermissions: PermissionENUM[],
    body: UpdateAssistPlatformConfigDTO,
  ): Promise<AssistPlatformConfig> {
    if (!actorPermissions.includes(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)) {
      throw new ForbiddenException('ASSIST_PLATFORM_CONFIGURE required');
    }

    const existing = await this.platformRepo.findOne({ where: {} });
    let vaultPath = existing?.apiKeyVaultPath ?? null;

    if (body.apiKey) {
      const path = vaultPath ?? `secret/data/assist/platform/${randomUUID()}`;
      await this.vault.write(path, body.apiKey, {
        organizationId: 'platform',
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: 'assist-platform-config-update',
        source: SecretAccessSourceENUM.SVC,
      });
      vaultPath = path;
    }

    const next: Partial<AssistPlatformConfig> = {
      ...existing,
      provider: body.provider ?? existing?.provider ?? AssistProviderENUM.ANTHROPIC,
      modelId: body.modelId ?? existing?.modelId ?? '',
      apiKeyVaultPath: vaultPath,
      updatedByUserId: actorUserId,
    };
    if (!existing) next.assistPlatformConfigId = randomUUID();

    if (!next.modelId) {
      throw new BadRequestException('modelId required for first-time platform config');
    }

    const saved = await this.platformRepo.save(next as AssistPlatformConfig);
    this.events.emit(ASSIST_CONFIG_EVENTS.PLATFORM_CONFIG_UPDATED, {
      assistPlatformConfigId: saved.assistPlatformConfigId,
      provider: saved.provider,
      modelId: saved.modelId,
      rotatedKey: Boolean(body.apiKey),
      updatedByUserId: actorUserId,
    });
    return saved;
  }

  async resolveForOrg(organizationId: string): Promise<ResolvedAssistConfig> {
    const org = await this.organizationRepoRead.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization ${organizationId} not found`);
    if (org.assistMode === AssistModeENUM.DISABLED) return { status: 'DISABLED' };

    if (org.assistMode === AssistModeENUM.PLATFORM_KEY) {
      const cfg = await this.platformRepoRead.findOne({ where: {} });
      if (!cfg || !cfg.apiKeyVaultPath) return { status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' };
      const apiKey = await this.vault.read(cfg.apiKeyVaultPath, {
        organizationId,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: 'assist-config-resolver',
        source: SecretAccessSourceENUM.SVC,
      });
      return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey };
    }

    // ORG_KEY
    const cfg = await this.orgRepoRead.findOne({ where: { organizationId } });
    if (!cfg || !cfg.apiKeySecretRefId) return { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };
    const ref = await this.secretRefRepoRead.findOne({ where: { secretRefId: cfg.apiKeySecretRefId } });
    if (!ref) return { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };
    const apiKey = await this.vault.read(ref.vaultPath, {
      organizationId,
      secretRefId: cfg.apiKeySecretRefId,
      actorType: SecretAccessActorTypeENUM.SYSTEM,
      actorId: 'assist-config-resolver',
      source: SecretAccessSourceENUM.SVC,
    });
    return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey };
  }
}
