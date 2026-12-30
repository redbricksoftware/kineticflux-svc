import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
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
  SecretMadeForENUM,
  SecretRef,
  UpdateAssistOrgConfigDTO,
  UpdateAssistPlatformConfigDTO,
  uuidv7,
} from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { VaultClient, isVaultValueMissing } from '../../secretRefs/services/vault.client.js';
import { ASSIST_ORG_KEY_PREFIX } from '../../secretRefs/secretRefNames.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { assertAssistBaseUrlAllowed } from '../../shared/network/assertAssistBaseUrl.js';
import { fetchPinned } from '../../shared/network/fetchPinned.js';
import { ASSIST_CONFIG_EVENTS } from '../events/assist-config.events.js';
import type { AssistAvailabilityDTO } from '../dto/assist-availability.dto.js';
import { AssistModelRegistryService, assertKeyForProviderChange } from './assist-model-registry.service.js';
import { assertStillPreparedAgainst, deleteReplacedSecret, deleteUnusedSecret, type ProviderKey } from './assist-key-switch.js';

export type ResolvedAssistConfig =
  { status: 'DISABLED' } | { status: 'NOT_CONFIGURED'; reason: 'platform_key_not_set' | 'org_key_not_set' } | { status: 'OK'; provider: AssistProviderENUM; modelId: string; apiKey: string; baseUrl: string | null; source: 'user' | 'org' | 'platform' };

/**
 * RES-SVC-9: wall-clock budget for the Ollama model-listing probe. Deliberately
 * far below `fetchPinned`'s 30s default — this is an admin-facing picklist
 * refresh whose target is a local or LAN Ollama in every supported deployment,
 * and the request is held open by a PLATFORM_ADMIN's browser while it runs.
 */
export const OLLAMA_PROBE_TIMEOUT_MS = 5_000;
/** An installed model takes some 400 bytes in the list. */
const MAX_MODEL_LIST_BYTES = 1024 * 1024;
const MAX_MODELS = 1_000;
const MAX_MODEL_NAME_CHARS = 256;

/** Whoever answers at that address decides what is in here. */
function modelNamesIn(answer: unknown): string[] {
  const models = (answer as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) return [];
  return (models as unknown[])
    .slice(0, MAX_MODELS)
    .map((model) => (model as { name?: unknown } | null)?.name)
    .filter((name): name is string => typeof name === 'string' && name.length > 0 && name.length <= MAX_MODEL_NAME_CHARS);
}

/**
 * Host (and port) of an admin-supplied URL, for log lines that must not echo a
 * path, query string, or any userinfo the operator may have pasted in.
 */
function safeHostForLog(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || '<empty>';
  } catch {
    return '<unparseable>';
  }
}

const MODE_RANK: Record<AssistModeENUM, number> = {
  [AssistModeENUM.DISABLED]: 0,
  [AssistModeENUM.ORG_KEY]: 1,
  [AssistModeENUM.PLATFORM_KEY]: 2,
};

const orgProviderKey = (row: AssistOrgConfig | null): ProviderKey | null => row && { provider: row.provider, secret: row.apiKeySecretRefId };
const platformProviderKey = (row: AssistPlatformConfig | null): ProviderKey | null => row && { provider: row.provider, secret: row.apiKeyVaultPath };

@Injectable()
export class AssistConfigService {
  private readonly logger = new Logger(AssistConfigService.name);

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
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly secretRefService: SecretRefService,
    private readonly modelRegistry: AssistModelRegistryService,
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

    const existing = await this.platformRepoRead.findOne({ where: {} });

    // Effective provider = the one this write lands on (explicit body value,
    // else the current row's). Reused for the OLLAMA carve-outs below (catalog
    // gate + keyless Vault-write skip) exactly as the vault-write branch does.
    const effectiveProvider = body.provider ?? existing?.provider;

    // Validate BEFORE any Vault write — an uncatalogued modelId previously
    // saved silently here too (see the matching updateOrgConfig comment
    // below); a PLATFORM-funded turn is the highest-blast-radius case since
    // every org on PLATFORM_KEY inherits this row. OLLAMA is exempt (F1): its
    // local models legitimately cost $0 and are never in the pricing catalog,
    // so the catalog check would otherwise reject every Ollama save.
    // A provider change re-checks the saved model, which belongs to the old one.
    const modelToCheck = body.modelId ?? (body.provider !== undefined && body.provider !== existing?.provider ? existing?.modelId : undefined);
    if (modelToCheck && effectiveProvider !== AssistProviderENUM.OLLAMA) {
      this.modelRegistry.assertKnown(effectiveProvider ?? AssistProviderENUM.ANTHROPIC, modelToCheck);
    }
    assertKeyForProviderChange(existing && { provider: existing.provider, hasKey: Boolean(existing.apiKeyVaultPath) }, effectiveProvider, body.apiKey);

    // F2 (parity with AssistUserConfigService.upsertMyConfig / SVC-SEC-095):
    // validate an admin-supplied Ollama baseUrl at WRITE time — BEFORE any Vault
    // write — so a blocked/private-host baseUrl is rejected at save rather than
    // silently persisting and only failing later at resolve/run time (incl. the
    // trust-and-safety screen fed by resolveForPlatform). Self-gates on
    // isDeployedEnv (strict in prod/staging; dev-loopback still saves). Skipped
    // when baseUrl is unset.
    if (body.baseUrl) {
      await assertAssistBaseUrlAllowed(body.baseUrl);
    }

    // F2: required-field presence check BEFORE any Vault write. `vault.write`
    // below COMMITS the platform key to Vault OUTSIDE any transaction, so the
    // old late `!next.modelId` throw (which ran AFTER the write) orphaned that
    // secret on a first-time apiKey-only-and-no-modelId PATCH. Validate here so
    // a bad first-time body aborts before any secret is written. `next.modelId`
    // resolved to `body.modelId ?? existing?.modelId ?? ''`, so an existing
    // row's modelId satisfies this and an apiKey-only rotation still proceeds.
    const effectiveModelId = body.modelId ?? existing?.modelId ?? '';
    if (!effectiveModelId) {
      throw new BadRequestException('modelId required for first-time platform config');
    }

    // See assist-key-switch.ts for why the steps below are in this order.
    // F4: an OLLAMA platform config has NO API key, so it does not carry the
    // stored `apiKeyVaultPath` forward (it would make the view report
    // `hasApiKey:true` for a keyless config).
    const isOllama = effectiveProvider === AssistProviderENUM.OLLAMA;
    const audit = { organizationId: null, actorType: SecretAccessActorTypeENUM.USER, actorId: actorUserId, source: SecretAccessSourceENUM.SVC };
    let vaultPath = isOllama ? null : (existing?.apiKeyVaultPath ?? null);
    let writtenPath: string | null = null;
    if (body.apiKey && !isOllama) {
      // Suffix-only path under the `secret/` KV mount; VaultClient adds the
      // `secret/data/` prefix when calling Vault. Only a key for the same
      // provider may overwrite the existing path.
      if (!vaultPath || effectiveProvider !== existing?.provider) vaultPath = `assist/platform/${randomUUID()}`;
      await this.vault.write(vaultPath, body.apiKey, audit);
      writtenPath = vaultPath;
    }

    // `kvDeleteMetadata` is idempotent (404 → ok) and destroys every version +
    // metadata (a full purge, not the version-only soft delete of `vault.delete`).
    const deleteSecret = (path: string) => this.vault.kvDeleteMetadata(path, { ...audit, actorType: SecretAccessActorTypeENUM.SYSTEM });
    let saved: AssistPlatformConfig;
    try {
      saved = await this.dataSource.transaction(async (em) => {
        const current = await em.findOne(AssistPlatformConfig, { where: {}, lock: { mode: 'pessimistic_write' } });
        assertStillPreparedAgainst(platformProviderKey(existing), platformProviderKey(current));
        const next: Partial<AssistPlatformConfig> = {
          ...current,
          provider: effectiveProvider ?? AssistProviderENUM.ANTHROPIC,
          modelId: body.modelId ?? current?.modelId ?? effectiveModelId,
          apiKeyVaultPath: vaultPath,
          baseUrl: body.baseUrl !== undefined ? body.baseUrl : (current?.baseUrl ?? null),
          updatedByUserId: actorUserId,
        };
        if (!current) next.assistPlatformConfigId = uuidv7();
        return em.save(AssistPlatformConfig, next as AssistPlatformConfig);
      });
    } catch (err) {
      await deleteUnusedSecret(this.logger, writtenPath, async () => (await this.platformRepo.findOne({ where: {} }))?.apiKeyVaultPath, deleteSecret);
      throw err;
    }
    await deleteReplacedSecret(this.logger, existing?.apiKeyVaultPath ?? null, vaultPath, deleteSecret);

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
      // F4: an OLLAMA config has no API key — report `hasApiKey:false` regardless
      // of a stale `apiKeyVaultPath` a pre-fix switch-to-OLLAMA may have left set.
      hasApiKey: cfg.provider !== AssistProviderENUM.OLLAMA && Boolean(cfg.apiKeyVaultPath),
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
      // F4: an OLLAMA config has no API key — report `hasApiKey:false` regardless
      // of a stale `apiKeySecretRefId` a pre-fix switch-to-OLLAMA may have left set.
      hasApiKey: cfg?.provider !== AssistProviderENUM.OLLAMA && Boolean(cfg?.apiKeySecretRefId),
      updatedAt: cfg?.standardFields?.updatedDate instanceof Date ? cfg.standardFields.updatedDate.toISOString() : null,
      baseUrl: cfg?.baseUrl ?? null,
      autonomyMaxSelfDrivenRuns: cfg?.autonomyMaxSelfDrivenRuns ?? null,
      autonomyMaxLoopWallClockMs: cfg?.autonomyMaxLoopWallClockMs ?? null,
      // SVC-SEC-094: read off `Organization`, not the config row — a
      // PLATFORM_KEY org has no `assist_org_configs` row but can still set the
      // policy, which is exactly why the column lives where it does.
      disallowUserByoKey: org.assistDisallowUserByoKey,
    };
  }

  /**
   * The EXACT message `VaultClient.kvReadVersion` throws (as a NestJS
   * NotFoundException) on a KV-v2 404 — the Phase-2 read path's equivalent of
   * the Phase-1 `VaultOperationError(404)`. Kept as a literal here (rather than
   * imported) so this service stays the only file this change touches; it must
   * track `vault.client.ts`'s `kvReadVersion` 404 branch. Matching this precise
   * message is what keeps `isVaultSecretMissing` from swallowing an UNRELATED
   * 404 (e.g. `resolve()`'s own "SecretRef … not found or inactive").
   */
  private static readonly VAULT_KV_MISSING_MESSAGE = 'Vault has no data at the requested path';

  /**
   * True when `err` is a Vault "secret missing" (404): the Postgres pointer (a
   * SecretRef row or apiKeyVaultPath) exists, but Vault holds no value at that
   * path — e.g. after a dev-vault reset wiped the KV store. This is a
   * data-integrity mismatch, so resolveForOrg degrades it to NOT_CONFIGURED
   * rather than surfacing an opaque 500. Any OTHER Vault fault (auth, 5xx
   * outage, malformed response) is a genuine error and must propagate.
   */
  private isVaultSecretMissing(err: unknown): boolean {
    // Phase-1 plaintext KV read (vault.read → execute): a missing secret is a
    // VaultOperationError carrying Vault's 404.
    if (isVaultValueMissing(err)) return true;
    // Phase-2 (F3): the Transit-wrapped read reaches vault.kvReadVersion(), which
    // throws a NestJS NotFoundException with a FIXED message on a 404 — NOT a
    // VaultOperationError — so a Phase-2 org whose KV value was wiped previously
    // surfaced a raw 404 instead of degrading. Scope STRICTLY to that exact
    // message so an unrelated NotFoundException is never mis-degraded to
    // NOT_CONFIGURED. `instanceof` is unreliable across realms under jest's ESM
    // vm-module runner (see vault.client.ts's duck-typed error handling), so the
    // 404 status is confirmed via `getStatus()` when the `instanceof` check does
    // not hold — the exact message is what actually narrows this.
    if (err !== null && typeof err === 'object' && (err as { message?: unknown }).message === AssistConfigService.VAULT_KV_MISSING_MESSAGE) {
      if (err instanceof NotFoundException) return true;
      const getStatus = (err as { getStatus?: unknown }).getStatus;
      if (typeof getStatus === 'function' && getStatus.call(err) === 404) return true;
    }
    return false;
  }

  /**
   * What `resolveForOrg` would find, from the rows alone: no key is read, so a page may ask at any
   * time. A key that has gone from the vault shows only when it is used.
   */
  async availabilityForOrg(organizationId: string): Promise<AssistAvailabilityDTO> {
    const org = await this.organizationRepoRead.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization ${organizationId} not found`);
    if (org.assistMode === AssistModeENUM.DISABLED) return { available: false, reason: 'disabled' };

    if (org.assistMode === AssistModeENUM.PLATFORM_KEY) {
      const cfg = await this.platformRepoRead.findOne({ where: {} });
      const usable = cfg?.provider === AssistProviderENUM.OLLAMA || Boolean(cfg?.apiKeyVaultPath);
      return usable ? { available: true, reason: null } : { available: false, reason: 'platform_not_configured' };
    }

    const cfg = await this.orgRepoRead.findOne({ where: { organizationId } });
    const usable = cfg?.provider === AssistProviderENUM.OLLAMA || (cfg?.apiKeySecretRefId && (await this.secretRefRepoRead.findOne({ where: { secretRefId: cfg.apiKeySecretRefId, organizationId } })));
    return usable ? { available: true, reason: null } : { available: false, reason: 'org_not_configured' };
  }

  async resolveForOrg(organizationId: string): Promise<ResolvedAssistConfig> {
    const org = await this.organizationRepoRead.findOne({ where: { organizationId } });
    if (!org) throw new NotFoundException(`Organization ${organizationId} not found`);
    if (org.assistMode === AssistModeENUM.DISABLED) return { status: 'DISABLED' };

    if (org.assistMode === AssistModeENUM.PLATFORM_KEY) {
      // Delegate to the shared platform-config resolver, preserving THIS org's
      // audit attribution on the platform-key Vault read (records which org's
      // PLATFORM_KEY session triggered the read).
      return this.resolvePlatformConfig(organizationId);
    }

    // ORG_KEY
    const cfg = await this.orgRepoRead.findOne({ where: { organizationId } });
    if (!cfg) return { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };

    if (cfg.provider === AssistProviderENUM.OLLAMA) {
      const baseUrl = cfg.baseUrl ?? 'http://localhost:11434';
      // SSRF guard (P0.4): see the PLATFORM_KEY branch above.
      await assertAssistBaseUrlAllowed(baseUrl);
      return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey: 'ollama', baseUrl, source: 'org' };
    }

    if (!cfg.apiKeySecretRefId) return { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };
    const ref = await this.secretRefRepoRead.findOne({ where: { secretRefId: cfg.apiKeySecretRefId, organizationId } });
    if (!ref) return { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };
    // Phase-aware resolve — handles Phase 1 (plaintext KV) and Phase 2 (Transit-wrapped
    // DEK + AES-GCM). Calling vault.read() directly returned ciphertext for Phase-2 orgs
    // whose migration sweep promoted this SecretRef to PHASE2 (XC-secrets-F1).
    let apiKey: string;
    try {
      apiKey = await this.secretRefService.resolve(organizationId, cfg.apiKeySecretRefId, 'assist-org-key');
    } catch (err) {
      if (this.isVaultSecretMissing(err)) {
        this.logger.warn(`resolveForOrg: ORG_KEY secret missing in Vault (SecretRef ${cfg.apiKeySecretRefId} row exists but no value) for org=${organizationId} — treating as NOT_CONFIGURED (re-save the org key)`);
        return { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };
      }
      throw err;
    }
    return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey, baseUrl: null, source: 'org' };
  }

  /**
   * Resolves the PLATFORM Assist config DIRECTLY — reads the single platform
   * config row and its Vault-stored key WITHOUT dispatching on any caller org's
   * `assistMode`. This is the config a trust-and-safety surface MUST use when the
   * screened party must not be able to influence the endpoint: the
   * community-template LLM secret-screen (SVC-SEC-165) runs against THIS config,
   * never `resolveForOrg(publisherOrgId)` — a hostile publisher could otherwise
   * point their own ORG_KEY/Ollama `baseUrl` at a rubber-stamp endpoint and
   * self-approve their own screen.
   *
   * Like the PLATFORM_KEY branch of `resolveForOrg`, it reads the platform vault
   * path via `this.vault.read` DIRECTLY — platform keys are org-agnostic
   * (organizationId = NULL) with no per-org Transit key, so this intentionally
   * does NOT route through `secretRefService` (documented exception, XC-secrets-F4;
   * this is why WS-7/SEC-165 does not touch secretRef.service.ts). Returns
   * NOT_CONFIGURED when the platform config / key is unset — the screen
   * fail-closes that to human review.
   */
  async resolveForPlatform(): Promise<ResolvedAssistConfig> {
    // No caller org — the platform key is org-agnostic, so the Vault access is
    // audited under organizationId=null with a dedicated system actor id.
    return this.resolvePlatformConfig(null);
  }

  /**
   * Shared platform-config resolution used by both the PLATFORM_KEY branch of
   * `resolveForOrg` (passing the caller org for audit attribution) and
   * `resolveForPlatform` (org-agnostic, audits under organizationId=null).
   */
  private async resolvePlatformConfig(auditOrgId: string | null): Promise<ResolvedAssistConfig> {
    const cfg = await this.platformRepoRead.findOne({ where: {} });
    if (!cfg) return { status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' };

    if (cfg.provider === AssistProviderENUM.OLLAMA) {
      const baseUrl = cfg.baseUrl ?? 'http://localhost:11434';
      // SSRF guard (P0.4): the resolved Ollama baseUrl is admin-supplied and
      // flows straight into the LLM SDK's baseURL. Strict public-URL check in
      // production/staging; dev-carve-out permits a local Ollama (localhost/LAN)
      // — see assertAssistBaseUrlAllowed (ASSIST-OLLAMA-LOCAL).
      await assertAssistBaseUrlAllowed(baseUrl);
      return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey: 'ollama', baseUrl, source: 'platform' };
    }

    if (!cfg.apiKeyVaultPath) return { status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' };
    // XC-secrets-F4: PLATFORM_KEY secrets are platform-level (organizationId = NULL) and
    // stored directly in Vault under an ops-controlled path.  Per-org Phase-2 cryptographic
    // isolation (Transit key wrapping via SecretRefService) only applies to tenant-scoped
    // SecretRefs.  Calling vault.read() directly here is intentional and correct — there is
    // no per-org Transit key for the platform config row.  This exception is documented and
    // will remain valid until we introduce a dedicated platform-secrets namespace in Phase-3.
    let apiKey: string;
    try {
      apiKey = await this.vault.read(cfg.apiKeyVaultPath, {
        organizationId: auditOrgId,
        actorType: SecretAccessActorTypeENUM.SYSTEM,
        actorId: auditOrgId ? 'assist-config-resolver' : 'assist-platform-resolver',
        source: SecretAccessSourceENUM.SVC,
      });
    } catch (err) {
      if (this.isVaultSecretMissing(err)) {
        this.logger.warn(`resolvePlatformConfig: PLATFORM_KEY secret missing in Vault (apiKeyVaultPath set but no value)${auditOrgId ? ` for org=${auditOrgId}` : ''} — treating as NOT_CONFIGURED (re-save the platform key)`);
        return { status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' };
      }
      throw err;
    }
    return { status: 'OK', provider: cfg.provider, modelId: cfg.modelId, apiKey, baseUrl: null, source: 'platform' };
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
    // NOTE: the modelId pricing-catalog gate and the Ollama baseUrl SSRF gate
    // run inside the ORG_KEY block below — that is where the effective provider
    // (and thus the OLLAMA carve-out) is known. body.modelId/baseUrl only reach
    // a write when targetMode === ORG_KEY (guarded above), so nothing is skipped.

    // Track the mode change intent — the actual DB write is deferred into the
    // transaction below so that a tx rollback leaves org.assistMode unchanged.
    let modeChanged = false;
    // Only these columns are written. Saving the whole row would also write back what it held
    // when it was read, and so bring back an organization that was deleted in the meantime.
    const orgPatch: Partial<Pick<Organization, 'assistMode' | 'assistDisallowUserByoKey'>> = {};
    let from: AssistModeENUM | null = null;
    if (body.mode && body.mode !== org.assistMode) {
      from = org.assistMode;
      orgPatch.assistMode = org.assistMode = body.mode;
      modeChanged = true;
    }

    // SVC-SEC-094: the personal-BYO-key policy is mode-INDEPENDENT — an org on
    // PLATFORM_KEY has the same reason to forbid personal keys as one on
    // ORG_KEY — so it cannot ride on `modeChanged`. Staged the same way (the
    // write is deferred to the save sites below) so a rolled-back transaction
    // reverts the policy along with everything else.
    let byoPolicyChanged = false;
    let byoPolicyFrom = false;
    if (body.disallowUserByoKey !== undefined && body.disallowUserByoKey !== org.assistDisallowUserByoKey) {
      byoPolicyFrom = org.assistDisallowUserByoKey;
      orgPatch.assistDisallowUserByoKey = org.assistDisallowUserByoKey = body.disallowUserByoKey;
      byoPolicyChanged = true;
    }
    // Either staged change means the `organizations` row must be persisted.
    const orgRowChanged = modeChanged || byoPolicyChanged;

    // Org-key write path (only meaningful when target mode is ORG_KEY).
    let orgConfig: AssistOrgConfig | null = null;
    if (targetMode === AssistModeENUM.ORG_KEY) {
      // Pre-write existence reads use the read replica (Hard Rule 1). The
      // subsequent vault.write + save() calls use write repos.
      const existing = await this.orgRepoRead.findOne({ where: { organizationId } });
      // Only a key for the same provider may replace the value of the existing secret.
      const sameProvider = body.provider === undefined || body.provider === existing?.provider;
      let secretRef = existing?.apiKeySecretRefId && sameProvider ? await this.secretRefRepoRead.findOne({ where: { secretRefId: existing.apiKeySecretRefId, organizationId } }) : null;

      // Effective provider = explicit body value else the current row's — the
      // same determination the vault-write branch below uses.
      const effectiveProvider = body.provider ?? existing?.provider;

      // modelId pricing-catalog gate (moved here from the top of the method so
      // the OLLAMA carve-out can see the effective provider). An uncatalogued
      // org modelId previously saved silently and priced at $0 forever — no
      // credit hold on a PLATFORM-funded turn. OLLAMA is exempt (F1): its local
      // models legitimately cost $0 and are never catalogued. Shared with
      // updatePlatformConfig + AssistUserConfigService via
      // AssistModelRegistryService.assertKnown so the three paths can't drift.
      // A provider change re-checks the saved model, which belongs to the old one.
      // A first-time body without a provider is refused further down.
      const modelToCheck = body.modelId ?? (body.provider !== undefined && body.provider !== existing?.provider ? existing?.modelId : undefined);
      // An empty id, also one that is stored, would skip the check below, then leave a row that cannot run.
      if (modelToCheck === '') {
        throw new BadRequestException('modelId required: pick a model');
      }
      if (modelToCheck && effectiveProvider && effectiveProvider !== AssistProviderENUM.OLLAMA) {
        this.modelRegistry.assertKnown(effectiveProvider, modelToCheck);
      }
      assertKeyForProviderChange(existing && { provider: existing.provider, hasKey: Boolean(existing.apiKeySecretRefId) }, effectiveProvider, body.apiKey);

      // F2 (parity with upsertMyConfig / SVC-SEC-095): validate an admin-supplied
      // Ollama baseUrl at WRITE time — BEFORE the Vault write / transaction — so a
      // blocked/private-host baseUrl is rejected at save rather than silently
      // persisting and only failing later at resolve/run time. Self-gates on
      // isDeployedEnv (strict in prod/staging; dev-loopback still saves).
      if (body.baseUrl) {
        await assertAssistBaseUrlAllowed(body.baseUrl);
      }

      const isOllama = effectiveProvider === AssistProviderENUM.OLLAMA;

      // F1: FIRST-TIME required-field presence check BEFORE the external secret
      // write below. secretRefService.create()/update() COMMIT the Vault secret
      // (and, for create, the SecretRef row) OUTSIDE this method's transaction,
      // so when this check ran AFTER the write an apiKey-only first-time PATCH
      // wrote+committed the secret and only THEN 400'd — orphaning it, and the
      // corrected retry then 409-collided on the same `__assist_org_key__` name
      // (the wedge). Validating here restores the "aborts before any DB
      // mutation" promise the secret-write comment makes.
      if (!existing && (body.provider || body.modelId || body.apiKey)) {
        if (!body.provider || !body.modelId) {
          throw new BadRequestException('provider and modelId required when first configuring ORG_KEY');
        }
      }

      // Secret write is external (cannot participate in the DB transaction) and
      // must happen before the DB writes so the secretRef row always points to
      // a valid vault path. Failure here aborts before any DB mutation.
      //
      // W0.12: route through SecretRefService (Phase-aware) instead of calling
      // vault.write() directly so a Phase-2 org stores AES-GCM ciphertext and the
      // row's migrationState/wrappedDek stay consistent. create()/update() persist
      // the SecretRef row themselves (outside this method's transaction), so the
      // transaction below never re-inserts it (see F3 note there).
      // See assist-key-switch.ts for why the steps are in this order.
      let writtenSecretRefId: string | null = null;
      if (body.apiKey && !isOllama) {
        if (!secretRef) {
          // New SecretRef: secretRefService.create() handles both the Vault write
          // and the row INSERT (Phase-aware) — persisted before we enter the tx.
          // Active secret names are unique per org, so each gets its own.
          secretRef = await this.secretRefService.create(organizationId, { name: `${ASSIST_ORG_KEY_PREFIX}${randomUUID()}`, kind: SecretKindENUM.API_KEY, value: body.apiKey, madeFor: SecretMadeForENUM.ASSIST_ORG }, actorUserId);
        } else {
          // Existing SecretRef: Phase-aware value update (W0.12).
          await this.secretRefService.update(organizationId, secretRef.secretRefId, { value: body.apiKey }, actorUserId);
        }
        writtenSecretRefId = secretRef.secretRefId;
      }

      // F5: does this PATCH actually CHANGE an Assist config field? An ORG_KEY
      // PATCH that only flips autonomy caps / mode (or is empty `{}`) must NOT
      // re-save the config row (bumping its updatedAt) or emit a spurious
      // `assist.org_config.updated` — which, with no row to describe, carried
      // `provider:undefined, modelId:undefined`.
      const configFieldChanged =
        (body.provider !== undefined && body.provider !== existing?.provider) ||
        (body.modelId !== undefined && body.modelId !== existing?.modelId) ||
        (body.baseUrl !== undefined && body.baseUrl !== (existing?.baseUrl ?? null)) ||
        // F4: switching to OLLAMA clears the stored key pointer — a real change.
        (isOllama && !!existing?.apiKeySecretRefId) ||
        body.apiKey !== undefined;

      const willInsertConfig = !existing && Boolean(body.provider || body.modelId || body.apiKey);
      const willUpdateConfig = Boolean(existing) && configFieldChanged;
      const configWritten = willInsertConfig || willUpdateConfig;

      // F4: an OLLAMA org config has NO API key. Do not carry a stale
      // apiKeySecretRefId forward (it makes the view report `hasApiKey:true` and
      // leaves the superseded SecretRef dangling).
      const nextSecretRefId = isOllama ? null : (secretRef?.secretRefId ?? existing?.apiKeySecretRefId ?? null);
      const deleteSecret = (secretRefId: string) => this.secretRefService.softDelete(organizationId, secretRefId, actorUserId);

      // Transaction: org mode-change + orgConfig upsert must be atomic. Moving
      // org.assistMode save INSIDE the transaction ensures that a tx rollback
      // (e.g. vault write succeeds but DB write fails) does not leave
      // assistMode=ORG_KEY with no AssistOrgConfig row (Assist silently broken).
      // The Vault write AND the SecretRef row insert both stay OUTSIDE (done by
      // secretRefService above — external service + already-committed row).
      const pendingModeChanged = orgRowChanged;
      try {
        orgConfig = await this.dataSource.transaction(async (em) => {
          // Save mode change inside the tx so a tx rollback reverts both the mode
          // and the OrgConfig writes atomically.
          if (pendingModeChanged) {
            await em.update(Organization, { organizationId }, orgPatch);
          }
          // F5: no config field changed — return the existing row UNCHANGED (so the
          // autonomy path below still sees a row) without re-saving it.
          if (!configWritten) return existing;

          // F3: the SecretRef row (when a key was supplied) is already persisted by
          // secretRefService.create()/update() ABOVE — outside this transaction —
          // so there is nothing to insert here.
          const current = await em.findOne(AssistOrgConfig, { where: { organizationId }, lock: { mode: 'pessimistic_write' } });
          assertStillPreparedAgainst(orgProviderKey(existing), orgProviderKey(current));
          return em.save(AssistOrgConfig, {
            ...current,
            organizationId,
            provider: body.provider ?? current?.provider,
            modelId: body.modelId ?? current?.modelId,
            apiKeySecretRefId: nextSecretRefId,
            baseUrl: body.baseUrl !== undefined ? body.baseUrl : (current?.baseUrl ?? null),
            updatedByUserId: actorUserId,
          } as AssistOrgConfig);
        });
      } catch (err) {
        await deleteUnusedSecret(this.logger, writtenSecretRefId, async () => (await this.orgConfigRepo.findOne({ where: { organizationId } }))?.apiKeySecretRefId, deleteSecret);
        throw err;
      }

      // F5: emit ONLY when a config row was actually written (insert or update).
      if (configWritten) {
        this.events.emit(ASSIST_CONFIG_EVENTS.ORG_CONFIG_UPDATED, {
          organizationId,
          provider: orgConfig?.provider,
          modelId: orgConfig?.modelId,
          rotatedKey: Boolean(body.apiKey),
          updatedByUserId: actorUserId,
        });
      }

      // After the commit. Only when a config row was written: a pure no-op must
      // not touch a legacy stale pointer (F5). softDelete hard-removes an unbound
      // ref (an Assist key is never flow-bound) and purges its Vault path.
      if (configWritten) await deleteReplacedSecret(this.logger, existing?.apiKeySecretRefId ?? null, nextSecretRefId, deleteSecret);
    }

    if (orgRowChanged && targetMode !== AssistModeENUM.ORG_KEY) {
      // ORG_KEY path already saves org inside the transaction above.
      // For all other mode changes (e.g. PLATFORM_KEY → DISABLED) — and for a
      // standalone SVC-SEC-094 policy flip on any non-ORG_KEY org — there is no
      // OrgConfig transaction, so the org row is saved here standalone.
      await this.organizationRepo.update({ organizationId }, orgPatch);
    }

    if (modeChanged) {
      this.events.emit(ASSIST_CONFIG_EVENTS.MODE_CHANGED, {
        orgId: organizationId,
        from,
        to: org.assistMode,
        actorUserId,
      });
    }

    // SVC-SEC-094: audit the policy flip in its own right. Turning it OFF
    // re-enables every user's personal key for this org, so it must be visible
    // as a discrete event rather than folded into a config-updated blob.
    if (byoPolicyChanged) {
      this.events.emit(ASSIST_CONFIG_EVENTS.BYO_POLICY_CHANGED, {
        organizationId,
        from: byoPolicyFrom,
        to: org.assistDisallowUserByoKey,
        actorUserId,
      });
    }

    // B1: persist per-org autonomy overrides (mode-independent). Only when an org
    // config row exists (provider/modelId are NOT NULL, so we cannot create a bare
    // row for PLATFORM_KEY orgs — documented v1 limitation).
    //
    // svc-03-F2: do NOT re-read from the read replica here — the ORG_KEY
    // transaction may have just committed a brand-new AssistOrgConfig row that has
    // not yet propagated to the replica (replica-lag read-after-write). Instead,
    // use the `orgConfig` value that is already in scope:
    //   - If we're in the ORG_KEY branch, `orgConfig` is the just-saved row.
    //   - If we're in any other mode, `orgConfig` may be null (PLATFORM_KEY orgs
    //     have no AssistOrgConfig row), in which case we cannot persist autonomy
    //     caps (documented v1 limitation — same guard as before).
    if (body.autonomyMaxSelfDrivenRuns !== undefined || body.autonomyMaxLoopWallClockMs !== undefined) {
      const rowForAutonomy = orgConfig ?? (await this.orgRepoRead.findOne({ where: { organizationId } }));
      if (rowForAutonomy) {
        const patch: { autonomyMaxSelfDrivenRuns?: number | null; autonomyMaxLoopWallClockMs?: number | null } = {};
        if (body.autonomyMaxSelfDrivenRuns !== undefined) patch.autonomyMaxSelfDrivenRuns = body.autonomyMaxSelfDrivenRuns;
        if (body.autonomyMaxLoopWallClockMs !== undefined) patch.autonomyMaxLoopWallClockMs = body.autonomyMaxLoopWallClockMs;
        await this.orgConfigRepo.update({ organizationId }, patch);
      }
    }

    return { org, orgConfig };
  }

  async listOllamaModels(baseUrl = ''): Promise<{ models: string[] }> {
    // Treat an empty/blank baseUrl as "not configured" and return silently.
    if (!baseUrl.trim()) return { models: [] };

    // XC-injection-sandbox-F7 / svc-03-F1: validate the EXACT url that will be
    // fetched (after the /api/tags join, not a separate baseUrl string) and use
    // fetchPinned — single DNS resolution + IP pinning — to close the TOCTOU
    // window between assertPublicUrlAsync and the subsequent fetch.
    try {
      const url = new URL('/api/tags', baseUrl).toString();
      const data = await fetchPinned(
        url,
        {
          // RES-SVC-9: this probe is reachable from two authenticated endpoints
          // and used to carry no signal at all — against a blackholed host it
          // hung for the OS resolver + connect budget (~130s observed) with the
          // admin's request held open. 5s is generous for a model listing that
          // is a local/LAN round-trip in every supported deployment, and it is
          // far tighter than fetchPinned's 30s default.
          redirect: 'manual',
          signal: AbortSignal.timeout(OLLAMA_PROBE_TIMEOUT_MS),
        },
        async (res) => {
          if (!res.ok) return null;
          try {
            return (await res.json()) as unknown;
          } catch {
            return null;
          }
        },
        // ASSIST-OLLAMA-LOCAL: allow loopback / LAN targets ONLY in dev — the whole
        // point of the "Ollama (local)" provider is to reach a locally-running
        // Ollama (default http://localhost:11434). The flag is inert in
        // production/staging (fetchPinned's isDeployedEnv gate), where the strict
        // public-only SSRF policy still applies.
        { field: 'baseUrl', allowPrivateTargets: true, maxResponseBytes: MAX_MODEL_LIST_BYTES },
      );
      return { models: modelNamesIn(data) };
    } catch (err) {
      // Degrade to an empty model list so the admin UI stays functional — but
      // SAY SO. This catch used to be a bare `catch {}`, which made an SSRF
      // block, a DNS failure, a timeout and a garbage response indistinguishable
      // from "this Ollama has no models installed": the picklist rendered empty
      // and nothing anywhere recorded why.
      this.logger.warn(`listOllamaModels: probe failed, degrading to an empty model list (baseUrl host=${safeHostForLog(baseUrl)}): ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
      return { models: [] };
    }
  }
}
