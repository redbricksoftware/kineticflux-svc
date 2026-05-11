import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'crypto';
import {
  AssistModeENUM,
  AssistOrgConfig,
  AssistOrgConfigViewDTO,
  AssistPlatformConfig,
  AssistPlatformConfigViewDTO,
  AssistProviderENUM,
  Organization,
  PermissionENUM,
  SecretAccessActorTypeENUM,
  SecretAccessSourceENUM,
  SecretKindENUM,
  SecretRef,
  UpdateAssistOrgConfigDTO,
  UpdateAssistPlatformConfigDTO,
  uuidv7,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { VaultClient } from '../../secretRefs/services/vault.client';
import { ASSIST_CONFIG_EVENTS } from '../events/assist-config.events';

export type ResolvedAssistConfig = { status: 'DISABLED' } | { status: 'NOT_CONFIGURED'; reason: 'platform_key_not_set' | 'org_key_not_set' } | { status: 'OK'; provider: AssistProviderENUM; modelId: string; apiKey: string; baseUrl: string | null };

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
    @InjectRepository(AssistOrgConfig) private readonly orgConfigRepo: Repository<AssistOrgConfig>,
    @InjectRepository(AssistOrgConfig, 'read') private readonly orgRepoRead: Repository<AssistOrgConfig>,
    @InjectRepository(Organization, 'read') private readonly organizationRepoRead: Repository<Organization>,
    private readonly events: KFEventEmitterV2,
    private readonly vault: VaultClient,
    @InjectRepository(SecretRef, 'read') private readonly secretRefRepoRead: Repository<SecretRef>,
    @InjectRepository(SecretRef) private secretRefRepo: Repository<SecretRef>,
    @InjectRepository(Organization) private organizationRepo: Repository<Organization>,
  ) {}

  validateModeTransition(actorPermissions: PermissionENUM[], from: AssistModeENUM, to: AssistModeENUM): void {
    if (from === to) return;
    if (actorPermissions.includes(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)) return;
    if (MODE_RANK[to] > MODE_RANK[from]) {
      throw new ForbiddenException(`Org admins cannot transition assistMode from ${from} to ${to}; only platform admins can.`);
    }
  }

  async updatePlatformConfig(actorUserId: string, actorPermissions: PermissionENUM[], body: UpdateAssistPlatformConfigDTO): Promise<AssistPlatformConfig> {
    if (!actorPermissions.includes(PermissionENUM.ASSIST_PLATFORM_CONFIGURE)) {
      throw new ForbiddenException('ASSIST_PLATFORM_CONFIGURE required');
    }

    const existing = await this.platformRepo.findOne({ where: {} });
    let vaultPath = existing?.apiKeyVaultPath ?? null;

    if (body.apiKey && (body.provider ?? existing?.provider) !== AssistProviderENUM.OLLAMA) {
      // Suffix-only path under the `secret/` KV mount; VaultClient adds the
      // `secret/data/` prefix when calling Vault.
      const path = vaultPath ?? `assist/platform/${randomUUID()}`;
      await this.vault.write(path, body.apiKey, {
        organizationId: null,
        actorType: SecretAccessActorTypeENUM.USER,
        actorId: actorUserId,
        source: SecretAccessSourceENUM.SVC,
      });
      vaultPath = path;
    }

    const next: Partial<AssistPlatformConfig> = {
      ...existing,
      provider: body.provider ?? existing?.provider ?? AssistProviderENUM.ANTHROPIC,
      modelId: body.modelId ?? existing?.modelId ?? '',
      apiKeyVaultPath: vaultPath,
      baseUrl: body.baseUrl !== undefined ? body.baseUrl : (existing?.baseUrl ?? null),
      updatedByUserId: actorUserId,
    };
    if (!existing) next.assistPlatformConfigId = uuidv7();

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

  async getPlatformConfigView(): Promise<AssistPlatformConfigViewDTO> {
    const cfg = await this.platformRepoRead.findOne({ where: {} });
    if (!cfg) return { provider: null, modelId: null, hasApiKey: false, updatedAt: null, baseUrl: null };
    return {
      provider: cfg.provider,
      modelId: cfg.modelId,
      hasApiKey: Boolean(cfg.apiKeyVaultPath),
      updatedAt: cfg.standardFields?.updatedDate instanceof Date ? cfg.standardFields.updatedDate.toISOString() : null,
      baseUrl: cfg.baseUrl ?? null,
    };
  }

  async getOrgConfigView(organizationId: string): Promise<AssistOrgConfigViewDTO> {
    const org = await this.organizationRepoRead.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization ${organizationId} not found`);
    const cfg = await this.orgRepoRead.findOne({ where: { organizationId } });
    return {
      mode: org.assistMode,
      provider: cfg?.provider ?? null,
      modelId: cfg?.modelId ?? null,
      hasApiKey: Boolean(cfg?.apiKeySecretRefId),
      updatedAt: cfg?.standardFields?.updatedDate instanceof Date ? cfg.standardFields.updatedDate.toISOString() : null,
      baseUrl: cfg?.baseUrl ?? null,
    };
  }

  async resolveForOrg(organizationId: string): Promise<ResolvedAssistConfig> {
    const org = await this.organizationRepoRead.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization ${organizationId} not found`);
    if (org.assistMode === AssistModeENUM.DISABLED) return { status: 'DISABLED' };

    if (org.assistMode === AssistModeENUM.PLATFORM_KEY) {
      const cfg = await this.platformRepoRead.findOne({ where: {} });
      if (!cfg) return { status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' };

      if (cfg.provider === AssistProviderENUM.OLLAMA) {
        return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey: 'ollama', baseUrl: cfg.baseUrl ?? 'http://localhost:11434' };
      }

      if (!cfg.apiKeyVaultPath) return { status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' };
      const apiKey = await this.vault.read(cfg.apiKeyVaultPath, {
        organizationId,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: 'assist-config-resolver',
        source: SecretAccessSourceENUM.SVC,
      });
      return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey, baseUrl: null };
    }

    // ORG_KEY
    const cfg = await this.orgRepoRead.findOne({ where: { organizationId } });
    if (!cfg) return { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };

    if (cfg.provider === AssistProviderENUM.OLLAMA) {
      return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey: 'ollama', baseUrl: cfg.baseUrl ?? 'http://localhost:11434' };
    }

    if (!cfg.apiKeySecretRefId) return { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };
    const ref = await this.secretRefRepoRead.findOne({ where: { secretRefId: cfg.apiKeySecretRefId, organizationId } });
    if (!ref) return { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };
    const apiKey = await this.vault.read(ref.vaultPath, {
      organizationId,
      secretRefId: cfg.apiKeySecretRefId,
      actorType: SecretAccessActorTypeENUM.SYSTEM,
      actorId: 'assist-config-resolver',
      source: SecretAccessSourceENUM.SVC,
    });
    return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey, baseUrl: null };
  }

  async updateOrgConfig(organizationId: string, actorUserId: string, actorPermissions: PermissionENUM[], body: UpdateAssistOrgConfigDTO): Promise<{ org: Organization; orgConfig: AssistOrgConfig | null }> {
    const org = await this.organizationRepo.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization ${organizationId} not found`);

    const targetMode = body.mode ?? org.assistMode;
    if (body.mode && body.mode !== org.assistMode) {
      this.validateModeTransition(actorPermissions, org.assistMode, body.mode);
    }
    if (targetMode !== AssistModeENUM.ORG_KEY && (body.provider || body.modelId || body.apiKey)) {
      throw new BadRequestException('provider/modelId/apiKey only accepted when target mode is ORG_KEY');
    }

    // Apply mode change first.
    let modeChanged = false;
    let from: AssistModeENUM | null = null;
    if (body.mode && body.mode !== org.assistMode) {
      from = org.assistMode;
      org.assistMode = body.mode;
      await this.organizationRepo.save(org);
      modeChanged = true;
    }

    // Org-key write path (only meaningful when target mode is ORG_KEY).
    let orgConfig: AssistOrgConfig | null = null;
    if (targetMode === AssistModeENUM.ORG_KEY) {
      const existing = await this.orgConfigRepo.findOne({ where: { organizationId } });
      let secretRef = existing?.apiKeySecretRefId ? await this.secretRefRepo.findOne({ where: { secretRefId: existing.apiKeySecretRefId } }) : null;

      if (body.apiKey && (body.provider ?? existing?.provider) !== AssistProviderENUM.OLLAMA) {
        if (!secretRef) {
          // Suffix-only path under the `secret/` KV mount.
          const vaultPath = `assist/org/${organizationId}/${randomUUID()}`;
          await this.vault.write(vaultPath, body.apiKey, {
            organizationId,
            actorType: SecretAccessActorTypeENUM.USER,
            actorId: actorUserId,
            source: SecretAccessSourceENUM.SVC,
          });
          secretRef = await this.secretRefRepo.save({
            secretRefId: uuidv7(),
            organizationId,
            name: '__assist_org_key__',
            kind: SecretKindENUM.API_KEY,
            vaultPath,
            isActive: true,
          } as SecretRef);
        } else {
          await this.vault.write(secretRef.vaultPath, body.apiKey, {
            organizationId,
            actorType: SecretAccessActorTypeENUM.USER,
            actorId: actorUserId,
            source: SecretAccessSourceENUM.SVC,
          });
        }
      }

      if (!existing && (body.provider || body.modelId || body.apiKey)) {
        if (!body.provider || !body.modelId) {
          throw new BadRequestException('provider and modelId required when first configuring ORG_KEY');
        }
        orgConfig = await this.orgConfigRepo.save({
          organizationId,
          provider: body.provider,
          modelId: body.modelId,
          apiKeySecretRefId: secretRef?.secretRefId ?? null,
          baseUrl: body.baseUrl !== undefined ? body.baseUrl : null,
          updatedByUserId: actorUserId,
        } as AssistOrgConfig);
      } else if (existing) {
        orgConfig = await this.orgConfigRepo.save({
          ...existing,
          provider: body.provider ?? existing.provider,
          modelId: body.modelId ?? existing.modelId,
          apiKeySecretRefId: secretRef?.secretRefId ?? existing.apiKeySecretRefId,
          baseUrl: body.baseUrl !== undefined ? body.baseUrl : (existing?.baseUrl ?? null),
          updatedByUserId: actorUserId,
        } as AssistOrgConfig);
      }

      this.events.emit(ASSIST_CONFIG_EVENTS.ORG_CONFIG_UPDATED, {
        organizationId,
        provider: orgConfig?.provider,
        modelId: orgConfig?.modelId,
        rotatedKey: Boolean(body.apiKey),
        updatedByUserId: actorUserId,
      });
    }

    if (modeChanged) {
      this.events.emit(ASSIST_CONFIG_EVENTS.MODE_CHANGED, {
        orgId: organizationId,
        from,
        to: org.assistMode,
        actorUserId,
      });
    }

    return { org, orgConfig };
  }

  async listOllamaModels(baseUrl: string): Promise<{ models: string[] }> {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      return { models: [] };
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) return { models: [] };
    // SSRF protection: in prod, block private/metadata IP ranges so an admin can't
    // probe the svc host's internals via this endpoint. Skipped when NODE_ENV is
    // anything other than 'production' (start:dev sets nothing) — local-Ollama is
    // the dominant dev workflow and the developer owns the host. Same dev-only
    // relaxation pattern as installMissingOrgFilterGuard.
    if (process.env.NODE_ENV === 'production') {
      const hostname = parsed.hostname;
      const blockedPatterns = [
        /^localhost$/i, // hostname loopback
        /^127\./, // IPv4 loopback (127.0.0.0/8)
        /^169\.254\./, // link-local (AWS metadata)
        /^10\./, // RFC-1918
        /^172\.(1[6-9]|2\d|3[01])\./, // RFC-1918
        /^192\.168\./, // RFC-1918
        /^0\./, // 0.0.0.0/8
        /^\[?::1\]?$/, // IPv6 loopback (with or without brackets)
        /^\[?fe[89ab][0-9a-f]:/i, // IPv6 link-local fe80::/10
        /^\[?f[cd][0-9a-f]{2}:/i, // IPv6 ULA fc00::/7
      ];
      if (blockedPatterns.some((p) => p.test(hostname))) return { models: [] };
    }

    try {
      const url = new URL('/api/tags', baseUrl).toString();
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (!res.ok) return { models: [] };
      const data = (await res.json()) as { models?: Array<{ name: string }> };
      return { models: (data.models ?? []).map((m) => m.name) };
    } catch {
      return { models: [] };
    }
  }
}
