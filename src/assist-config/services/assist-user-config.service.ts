import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { AssistModeENUM, AssistProviderENUM, Organization, SecretAccessActorTypeENUM, SecretAccessSourceENUM, SecretKindENUM, SecretRef } from '@kineticflux/shared-dto';
import type { AssistUserConfigViewDTO, UpdateAssistUserConfigDTO } from '@kineticflux/shared-dto/assist/assistUserConfig.dto';
import { assertAssistBaseUrlAllowed } from '../../shared/network/assertAssistBaseUrl.js';
import { AssistUserConfig } from '../entities/assist-user-config.entity.js';
import { VaultClient, VaultOperationError } from '../../secretRefs/services/vault.client.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { AssistAvailabilityViewDTO } from '../dto/assist-availability.dto.js';
import { AssistConfigService, type ResolvedAssistConfig } from './assist-config.service.js';
import { AssistModelRegistryService, assertKeyForProviderChange } from './assist-model-registry.service.js';
import { assertStillPreparedAgainst, deleteReplacedSecret, deleteUnusedSecret, type ProviderKey } from './assist-key-switch.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { ASSIST_CONFIG_EVENTS } from '../events/assist-config.events.js';

const providerKey = (row: AssistUserConfig | null): ProviderKey | null => row && { provider: row.provider, secret: row.apiKeySecretRefId };

@Injectable()
export class AssistUserConfigService {
  private readonly logger = new Logger(AssistUserConfigService.name);

  constructor(
    @InjectRepository(AssistUserConfig) private readonly repo: Repository<AssistUserConfig>,
    @InjectRepository(AssistUserConfig, 'read') private readonly repoRead: Repository<AssistUserConfig>,
    @InjectRepository(SecretRef) private readonly secretRefRepo: Repository<SecretRef>,
    @InjectRepository(SecretRef, 'read') private readonly secretRefRepoRead: Repository<SecretRef>,
    private readonly vault: VaultClient,
    private readonly secretRefService: SecretRefService,
    private readonly assistConfig: AssistConfigService,
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(Organization, 'read') private readonly organizationRepoRead: Repository<Organization>,
    private readonly events: KFEventEmitterV2,
    private readonly modelRegistry: AssistModelRegistryService,
  ) {}

  async resolveForUser(orgId: string, userId: string): Promise<ResolvedAssistConfig> {
    const cfg = await this.repoRead.findOne({ where: { organizationId: orgId, userId } });

    if (cfg && this.isComplete(cfg)) {
      // Fix 1 (SEV-M): check org DISABLED kill-switch BEFORE honoring the user's
      // personal BYO key. An org admin sets DISABLED to stop ALL LLM access for
      // the org — a personal key must not be a bypass vector.
      const org = await this.organizationRepoRead.findOne({ where: { organizationId: orgId } });
      if (org?.assistMode === AssistModeENUM.DISABLED) {
        return { status: 'DISABLED' };
      }

      // SVC-SEC-094: the org-governance override. DISABLED (above) was
      // previously the ONLY thing an org could do about personal BYO keys —
      // all-or-nothing — so an org that wanted its own key enforced had to turn
      // Assist off entirely. With this flag set, the user branch is skipped and
      // resolution falls through to the org/platform config: Assist stays on,
      // but org flow/graph context can no longer be routed to a user-chosen
      // endpoint (a keyless Ollama at an arbitrary baseUrl is the sharp case)
      // outside the org's model governance and cost metering.
      //
      // Deliberately placed BEFORE the vault read, so a disallowed personal key
      // is never even decrypted. The user's stored config is left intact — this
      // is a policy override, not a deletion, and clearing the flag must restore
      // the user's own config rather than silently having discarded it.
      if (org?.assistDisallowUserByoKey) {
        this.logger.log(`resolveForUser: org=${orgId} disallows user BYO Assist keys — ignoring user=${userId} personal config and resolving against the org/platform key`);
        return this.assistConfig.resolveForOrg(orgId);
      }

      if (cfg.provider === AssistProviderENUM.OLLAMA) {
        const baseUrl = cfg.baseUrl ?? 'http://localhost:11434';
        // Strict public-URL check in prod/staging; dev-carve-out permits a local
        // Ollama (localhost/LAN) — see assertAssistBaseUrlAllowed (ASSIST-OLLAMA-LOCAL).
        await assertAssistBaseUrlAllowed(baseUrl);
        return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey: 'ollama', baseUrl, source: 'user' };
      }

      // SVC-BUG-009: if the SecretRef row exists but its Vault value is gone (e.g. a
      // dev-vault reset), readUserKey throws VaultOperationError(404). Mirror
      // resolveForOrg's degradation: treat a vault-missing user key as "no usable user
      // key" and fall through to the org/platform config instead of surfacing a 500 on
      // every Assist turn.
      let apiKey: string | null;
      try {
        apiKey = await this.readUserKey(cfg, orgId);
      } catch (err) {
        if (err instanceof VaultOperationError && err.vaultStatus === 404) {
          this.logger.warn(`resolveForUser: user BYO key secret missing in Vault (SecretRef ${cfg.apiKeySecretRefId} row exists but no value) for org=${orgId} user=${userId} — falling back to org config`);
          apiKey = null;
        } else {
          throw err;
        }
      }
      if (apiKey !== null) {
        return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey, baseUrl: null, source: 'user' };
      }
    }

    return this.assistConfig.resolveForOrg(orgId);
  }

  /** `mine` is what `resolveForUser` would find, `org` what `resolveForOrg` would, both without reading a key. */
  async getAvailability(orgId: string, userId: string): Promise<AssistAvailabilityViewDTO> {
    const org = await this.assistConfig.availabilityForOrg(orgId);
    if (org.available || org.reason === 'disabled') return { mine: org, org };
    return { mine: (await this.hasUsablePersonalKey(orgId, userId)) ? { available: true, reason: null } : org, org };
  }

  private async hasUsablePersonalKey(orgId: string, userId: string): Promise<boolean> {
    const cfg = await this.repoRead.findOne({ where: { organizationId: orgId, userId } });
    if (!cfg || !this.isComplete(cfg)) return false;
    const org = await this.organizationRepoRead.findOne({ where: { organizationId: orgId } });
    if (org?.assistDisallowUserByoKey) return false;
    if (cfg.provider === AssistProviderENUM.OLLAMA) return true;
    return Boolean(await this.secretRefRepoRead.findOne({ where: { secretRefId: cfg.apiKeySecretRefId!, organizationId: orgId } }));
  }

  private isComplete(cfg: AssistUserConfig): boolean {
    if (!cfg.provider || !cfg.modelId) return false;
    if (cfg.provider === AssistProviderENUM.OLLAMA) return true;
    return Boolean(cfg.apiKeySecretRefId);
  }

  private async readUserKey(cfg: AssistUserConfig, orgId: string): Promise<string | null> {
    if (!cfg.apiKeySecretRefId) return null;
    const ref = await this.secretRefRepoRead.findOne({ where: { secretRefId: cfg.apiKeySecretRefId, organizationId: orgId } });
    if (!ref) return null;
    // Phase-aware resolve — handles Phase 1 (plaintext KV) and Phase 2 (Transit-wrapped
    // DEK + AES-GCM). Calling vault.read() directly returned ciphertext for Phase-2 orgs
    // whose migration sweep promoted this SecretRef to PHASE2 (XC-secrets-F1).
    return this.secretRefService.resolve(orgId, cfg.apiKeySecretRefId, 'assist-user-key');
  }

  async getMyConfigView(orgId: string, userId: string): Promise<AssistUserConfigViewDTO> {
    const cfg = await this.repoRead.findOne({ where: { organizationId: orgId, userId } });
    if (!cfg) return { provider: null, modelId: null, hasApiKey: false, baseUrl: null, updatedAt: null };
    return {
      provider: cfg.provider,
      modelId: cfg.modelId,
      hasApiKey: Boolean(cfg.apiKeySecretRefId),
      baseUrl: cfg.baseUrl ?? null,
      updatedAt: cfg.updatedAt instanceof Date ? cfg.updatedAt.toISOString() : null,
    };
  }

  async upsertMyConfig(orgId: string, userId: string, body: UpdateAssistUserConfigDTO): Promise<AssistUserConfigViewDTO> {
    const existing = await this.repoRead.findOne({ where: { organizationId: orgId, userId } });

    const provider = body.provider ?? existing?.provider;
    const modelId = body.modelId ?? existing?.modelId;

    if (!provider || !modelId) {
      throw new BadRequestException('provider and modelId required');
    }

    // assist_user_configs.modelId was previously accepted unvalidated — same
    // gap as AssistConfigService.updateOrgConfig/updatePlatformConfig (an
    // uncatalogued model silently prices at $0, so a PLATFORM-funded turn
    // takes no credit hold once the user's BYO-key config falls through).
    // Shared validator: AssistModelRegistryService.assertKnown. OLLAMA is exempt
    // (F1): its local models legitimately cost $0 and are never catalogued, so
    // the catalog check would otherwise reject every Ollama user-config save —
    // matching the keyless-Ollama carve-out below (`provider` is the effective
    // provider = body.provider ?? existing?.provider, computed above).
    // A provider change re-checks the saved model, which belongs to the old one.
    if ((body.modelId || provider !== existing?.provider) && provider !== AssistProviderENUM.OLLAMA) {
      this.modelRegistry.assertKnown(provider, modelId);
    }
    assertKeyForProviderChange(existing && { provider: existing.provider, hasKey: Boolean(existing.apiKeySecretRefId) }, provider, body.apiKey);

    // SVC-SEC-095: reject a private/blocked-host BYO baseUrl at WRITE time (defense in
    // depth on top of the provider.factory build-time pin, SVC-SEC-048), BEFORE any
    // vault write, so a rejected baseUrl never leaves an orphan secret behind. Reuses
    // the same isDeployedEnv-gated Assist policy — strict in prod/staging, dev-loopback
    // (local Ollama) still saves. Skipped when baseUrl is unset/cleared.
    if (body.baseUrl) {
      await assertAssistBaseUrlAllowed(body.baseUrl);
    }

    // Determine new apiKeySecretRefId. We only write/update the vault key when
    // body.apiKey is supplied AND provider is not Ollama (Ollama is keyless).
    // See assist-key-switch.ts for why the steps are in this order.
    let apiKeySecretRefId = existing?.apiKeySecretRefId ?? null;
    let writtenSecretRefId: string | null = null;

    if (body.apiKey && provider !== AssistProviderENUM.OLLAMA) {
      // Only a key for the same provider may replace the value of the existing secret.
      const existingSecretRef = existing?.apiKeySecretRefId && provider === existing.provider ? await this.secretRefRepoRead.findOne({ where: { secretRefId: existing.apiKeySecretRefId, organizationId: orgId } }) : null;

      if (existingSecretRef) {
        // Rotate: Phase-aware value update — W0.12 fix. Routes through
        // SecretRefService.update() so a Phase-2 org re-encrypts under the
        // DEK+KEK chain instead of writing plaintext.
        await this.secretRefService.update(orgId, existingSecretRef.secretRefId, { value: body.apiKey }, userId);
        apiKeySecretRefId = existingSecretRef.secretRefId;
      } else {
        // New key: Phase-aware create — W0.12 fix. Routes through
        // SecretRefService.create() which handles both the Vault write and the
        // row INSERT (Phase-aware), OUTSIDE this method's transaction below.
        // Active secret names are unique per org, so each gets its own.
        const created = await this.secretRefService.create(orgId, { name: `__assist_user_key__${randomUUID()}`, kind: SecretKindENUM.API_KEY, value: body.apiKey }, userId);
        apiKeySecretRefId = created.secretRefId;
      }
      writtenSecretRefId = apiKeySecretRefId;
    }

    const deleteSecret = (secretRefId: string) => this.secretRefService.softDelete(orgId, secretRefId, userId);
    try {
      await this.dataSource.transaction(async (em) => {
        const current = await em.findOne(AssistUserConfig, { where: { organizationId: orgId, userId }, lock: { mode: 'pessimistic_write' } });
        assertStillPreparedAgainst(providerKey(existing), providerKey(current));
        // The SecretRef row (when a key was supplied) is already persisted by
        // secretRefService.create()/update() ABOVE — outside this transaction —
        // so there is nothing to insert here.
        await em.save(AssistUserConfig, {
          ...(current ?? {}),
          organizationId: orgId,
          userId,
          provider,
          modelId: body.modelId ?? current?.modelId ?? modelId,
          apiKeySecretRefId,
          baseUrl: body.baseUrl !== undefined ? body.baseUrl : (current?.baseUrl ?? null),
        } as AssistUserConfig);
      });
    } catch (err) {
      await deleteUnusedSecret(this.logger, writtenSecretRefId, async () => (await this.repo.findOne({ where: { organizationId: orgId, userId } }))?.apiKeySecretRefId, deleteSecret);
      throw err;
    }
    await deleteReplacedSecret(this.logger, existing?.apiKeySecretRefId ?? null, apiKeySecretRefId, deleteSecret);

    this.events.emit(ASSIST_CONFIG_EVENTS.USER_CONFIG_UPDATED, { organizationId: orgId, userId, provider, modelId, rotatedKey: Boolean(body.apiKey) });

    return this.getMyConfigView(orgId, userId);
  }

  async deleteMyConfig(orgId: string, userId: string): Promise<void> {
    const existing = await this.repoRead.findOne({ where: { organizationId: orgId, userId } });
    if (!existing) return;

    // Best-effort revoke children (vault + SecretRef) BEFORE deleting the config
    // row, so a vault failure doesn't leave an orphan config with no children to clean.
    if (existing.apiKeySecretRefId) {
      try {
        const ref = await this.secretRefRepoRead.findOne({ where: { secretRefId: existing.apiKeySecretRefId, organizationId: orgId } });
        if (ref) {
          await this.vault.delete(ref.vaultPath, {
            organizationId: orgId,
            actorType: SecretAccessActorTypeENUM.USER,
            actorId: userId,
            source: SecretAccessSourceENUM.SVC,
          });
          await this.secretRefRepo.delete({ secretRefId: existing.apiKeySecretRefId, organizationId: orgId });
        }
      } catch {
        this.logger.warn(`Failed to revoke user assist key from vault during deleteMyConfig — continuing. orgId=${orgId} userId=${userId} secretRefId=${existing.apiKeySecretRefId}`, AssistUserConfigService.name);
      }
    }

    await this.repo.delete({ organizationId: orgId, userId });
    this.events.emit(ASSIST_CONFIG_EVENTS.USER_CONFIG_DELETED, { organizationId: orgId, userId });
  }
}
