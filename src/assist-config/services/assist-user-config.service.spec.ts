import { jest as jestEsm } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { AssistModeENUM, AssistProviderENUM, Organization, SecretRef } from '@kineticflux/shared-dto';
import { DataSource, Repository } from 'typeorm';
import type { AssistConfigService } from './assist-config.service.js';
import type { AssistModelRegistryService } from './assist-model-registry.service.js';
import type { VaultClient } from '../../secretRefs/services/vault.client.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { AssistUserConfig } from '../entities/assist-user-config.entity.js';

// ── ESM mock: assertPublicUrlAsync from shared-dto/network ───────────────────
// Must be declared BEFORE the dynamic import of the SUT. The mock must include
// ALL exports consumed by transitive imports (e.g. fetchPinned uses isBlockedIp).
const assertPublicUrlAsync = jest.fn().mockResolvedValue(undefined);
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync,
  assertPublicUrlSync: jest.fn().mockReturnValue(undefined),
  isBlockedIp: jest.fn().mockReturnValue(false),
  normalizeNumericHost: jest.fn((h: string) => h),
}));

const { AssistUserConfigService } = await import('./assist-user-config.service.js');

const orgId = 'org-00000001';
const userId = 'user-00000001';

function makeConfig(overrides: Partial<AssistUserConfig> = {}): AssistUserConfig {
  return {
    id: 'id-1',
    organizationId: orgId,
    userId,
    provider: AssistProviderENUM.ANTHROPIC,
    modelId: 'claude-opus-5-6',
    apiKeySecretRefId: 'ref-1',
    baseUrl: null,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  };
}

function buildSvc({
  userConfig = null as AssistUserConfig | null,
  secretRef = null as { secretRefId: string; vaultPath: string; organizationId: string; isActive: boolean } | null,
  vaultRead = jest.fn().mockResolvedValue('user-plaintext-key'),
  vaultWrite = jest.fn().mockResolvedValue(undefined),
  vaultDelete = jest.fn().mockResolvedValue(undefined),
  // Phase-aware resolve mock — replaces vault.read in the readUserKey path (XC-secrets-F1).
  secretRefResolve = jest.fn().mockResolvedValue('user-plaintext-key'),
  // W0.12: Phase-aware create/update mocks — replace vault.write in upsertMyConfig.
  secretRefCreate = jest
    .fn()
    .mockImplementation((_orgId: string, dto: { name: string; kind: string; value: string }) =>
      Promise.resolve({ secretRefId: 'new-ref', organizationId: orgId, name: dto.name, kind: dto.kind, vaultPath: `orgs/${orgId}/new-ref`, migrationState: 'PHASE2', wrappedDek: 'wrapped', isActive: true }),
    ),
  secretRefUpdate = jest.fn().mockResolvedValue(undefined),
  assistConfigResolveForOrg = jest.fn().mockResolvedValue({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-3', apiKey: 'org-key', baseUrl: null, source: 'org' }),
  orgAssistMode = AssistModeENUM.ORG_KEY,
  // SVC-SEC-094 — the org policy that ignores personal BYO keys.
  orgDisallowUserByoKey = false,
  // Defaults to "every modelId is known" so the many pre-existing tests here
  // (real historical model ids like 'claude-opus-5-6') don't need to know
  // about the registry at all. The modelId-validation tests override this.
  modelRegistryIsKnown = jest.fn().mockReturnValue(true),
}: {
  userConfig?: AssistUserConfig | null;
  secretRef?: { secretRefId: string; vaultPath: string; organizationId: string; isActive: boolean } | null;
  vaultRead?: jest.Mock;
  vaultWrite?: jest.Mock;
  vaultDelete?: jest.Mock;
  secretRefResolve?: jest.Mock;
  secretRefCreate?: jest.Mock;
  secretRefUpdate?: jest.Mock;
  assistConfigResolveForOrg?: jest.Mock;
  orgAssistMode?: AssistModeENUM | null;
  orgDisallowUserByoKey?: boolean;
  modelRegistryIsKnown?: jest.Mock;
} = {}) {
  const repoRead: { findOne: jest.Mock } = { findOne: jest.fn().mockResolvedValue(userConfig) };
  const repo: { delete: jest.Mock; save: jest.Mock } = {
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
    save: jest.fn().mockImplementation((e: unknown) => Promise.resolve(e)),
  };
  const secretRefRepoRead: { findOne: jest.Mock } = { findOne: jest.fn().mockResolvedValue(secretRef) };
  const secretRefRepo: { delete: jest.Mock; save: jest.Mock } = {
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
    save: jest.fn().mockImplementation((e: unknown) => Promise.resolve(e)),
  };
  const vault: Partial<VaultClient> = {
    read: vaultRead,
    write: vaultWrite,
    delete: vaultDelete,
  };
  // Phase-aware service mocks (XC-secrets-F1 resolve, W0.12 create+update).
  const secretRefService: Partial<SecretRefService> = {
    resolve: secretRefResolve,
    create: secretRefCreate,
    update: secretRefUpdate,
    softDelete: jest.fn().mockResolvedValue({ hardDeleted: true }),
  };
  const assistConfig: Partial<AssistConfigService> = {
    resolveForOrg: assistConfigResolveForOrg,
  };
  const emSave = jest.fn().mockImplementation((_Entity: unknown, entity: unknown) => Promise.resolve(entity));
  const dataSource = {
    transaction: jest.fn().mockImplementation((fn: (em: { findOne: jest.Mock; save: jest.Mock }) => Promise<unknown>) => fn({ findOne: jest.fn().mockResolvedValue(userConfig), save: emSave })),
  };
  const organizationRepoRead: { findOne: jest.Mock } = {
    findOne: jest.fn().mockResolvedValue(orgAssistMode !== null ? ({ assistMode: orgAssistMode, assistDisallowUserByoKey: orgDisallowUserByoKey } as Partial<Organization>) : null),
  };
  const events: { emit: jest.Mock } = { emit: jest.fn() };
  // assertKnown mirrors the real AssistModelRegistryService implementation so
  // it actually throws BadRequestException on isKnown()===false.
  const modelRegistry: { isKnown: jest.Mock; assertKnown: jest.Mock } = {
    isKnown: modelRegistryIsKnown,
    assertKnown: jest.fn(),
  };
  modelRegistry.assertKnown.mockImplementation((_provider: AssistProviderENUM, modelId: string) => {
    if (!(modelRegistry.isKnown(modelId) as boolean)) {
      throw new BadRequestException(`Unknown Assist modelId '${modelId}' — not present in the pricing catalog`);
    }
  });

  const svc = new AssistUserConfigService(
    repo as unknown as Repository<AssistUserConfig>,
    repoRead as unknown as Repository<AssistUserConfig>,
    secretRefRepo as unknown as Repository<SecretRef>,
    secretRefRepoRead as unknown as Repository<SecretRef>,
    vault as unknown as VaultClient,
    secretRefService as unknown as SecretRefService,
    assistConfig as unknown as AssistConfigService,
    dataSource as unknown as DataSource,
    organizationRepoRead as unknown as Repository<Organization>,
    events as unknown as KFEventEmitterV2,
    modelRegistry as unknown as AssistModelRegistryService,
  );

  return { svc, repo, repoRead, secretRefRepo, secretRefRepoRead, vault, secretRefService, secretRefCreate, secretRefUpdate, assistConfig, emSave, dataSource, organizationRepoRead, events, modelRegistry };
}

describe('AssistUserConfigService.getAvailability', () => {
  const secretRef = { secretRefId: 'ref-1', vaultPath: 'p', organizationId: orgId, isActive: true };
  const yes = { available: true, reason: null };
  const no = { available: false, reason: 'org_not_configured' };
  const off = { available: false, reason: 'disabled' };
  it.each([
    ['an org key is enough', {}, yes, yes],
    ['a personal key serves only the person', { userConfig: makeConfig(), secretRef }, no, yes],
    ['a personal Ollama too', { userConfig: makeConfig({ provider: AssistProviderENUM.OLLAMA, apiKeySecretRefId: null }) }, no, yes],
    ['none', {}, no, no],
    ['a personal key without its secret', { userConfig: makeConfig() }, no, no],
    ['a personal key that the org does not allow', { userConfig: makeConfig(), secretRef, orgDisallowUserByoKey: true }, no, no],
    ['a personal key does not get past the switch of the org', { userConfig: makeConfig(), secretRef, orgAssistMode: AssistModeENUM.DISABLED }, off, off],
  ])('%s', async (_what, rows, org, mine) => {
    const { svc, assistConfig, secretRefService } = buildSvc(rows);
    assistConfig.availabilityForOrg = jest.fn().mockResolvedValue(org);
    await expect(svc.getAvailability(orgId, userId)).resolves.toEqual({ mine, org });
    expect(secretRefService.resolve).not.toHaveBeenCalled();
    (assistConfig.resolveForOrg as jest.Mock).mockResolvedValue({ status: org.available ? 'OK' : 'NOT_CONFIGURED' });
    const { status } = await svc.resolveForUser(orgId, userId);
    if (org !== off) expect(status === 'OK').toBe(mine.available);
  });
});

describe('AssistUserConfigService.resolveForUser', () => {
  beforeEach(() => {
    assertPublicUrlAsync.mockReset();
    assertPublicUrlAsync.mockResolvedValue(undefined);
  });

  it('returns source:user with the user key — routes through SecretRefService.resolve (XC-secrets-F1)', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
    const secretRef = { secretRefId: 'ref-1', vaultPath: 'assist/user/org/user/some-uuid', organizationId: orgId, isActive: true };
    const secretRefResolve = jest.fn().mockResolvedValue('user-plaintext-key');
    const { svc, assistConfig } = buildSvc({ userConfig, secretRef, secretRefResolve });

    const result = await svc.resolveForUser(orgId, userId);

    expect(result).toEqual({
      status: 'OK',
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKey: 'user-plaintext-key',
      baseUrl: null,
      source: 'user',
    });
    // Phase-aware resolve must be called with (orgId, secretRefId, callerContext).
    expect(secretRefResolve).toHaveBeenCalledWith(orgId, 'ref-1', 'assist-user-key');
    // Must NOT fall through to org config
    expect(assistConfig.resolveForOrg).not.toHaveBeenCalled();
  });

  it('returns source:user for a complete Ollama user config; baseUrl SSRF gate skipped in dev (ASSIST-OLLAMA-LOCAL)', async () => {
    const userConfig = makeConfig({
      provider: AssistProviderENUM.OLLAMA,
      modelId: 'gemma4:latest',
      apiKeySecretRefId: null,
      baseUrl: 'http://ollama.local:11434',
    });
    const { svc, assistConfig } = buildSvc({ userConfig });

    const result = await svc.resolveForUser(orgId, userId);

    expect(result).toEqual({
      status: 'OK',
      provider: AssistProviderENUM.OLLAMA,
      modelId: 'gemma4:latest',
      apiKey: 'ollama',
      baseUrl: 'http://ollama.local:11434',
      source: 'user',
    });
    // NODE_ENV=test is non-deployed → assertAssistBaseUrlAllowed skips the check.
    expect(assertPublicUrlAsync).not.toHaveBeenCalled();
    expect(assistConfig.resolveForOrg).not.toHaveBeenCalled();
  });

  it('propagates rejection from assertPublicUrlAsync for Ollama user config in a DEPLOYED env', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const userConfig = makeConfig({
        provider: AssistProviderENUM.OLLAMA,
        modelId: 'gemma4:latest',
        apiKeySecretRefId: null,
        baseUrl: 'http://169.254.169.254',
      });
      assertPublicUrlAsync.mockRejectedValueOnce(new Error('baseUrl: host not allowed'));
      const { svc } = buildSvc({ userConfig });

      await expect(svc.resolveForUser(orgId, userId)).rejects.toThrow(/host not allowed/i);
      expect(assertPublicUrlAsync).toHaveBeenCalledWith('http://169.254.169.254', 'baseUrl');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('falls back to resolveForOrg when no user config row exists', async () => {
    const { svc, assistConfig } = buildSvc({ userConfig: null });
    const sentinel = { status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-3', apiKey: 'org-key', baseUrl: null, source: 'org' };
    (assistConfig.resolveForOrg as jest.Mock).mockResolvedValue(sentinel);

    const result = await svc.resolveForUser(orgId, userId);

    expect(assistConfig.resolveForOrg).toHaveBeenCalledWith(orgId);
    expect(result).toEqual(sentinel);
  });

  it('falls back to resolveForOrg when non-Ollama config missing apiKeySecretRefId', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: null });
    const { svc, assistConfig } = buildSvc({ userConfig });
    const sentinel = { status: 'NOT_CONFIGURED', reason: 'org_key_not_set' };
    (assistConfig.resolveForOrg as jest.Mock).mockResolvedValue(sentinel);

    const result = await svc.resolveForUser(orgId, userId);

    expect(assistConfig.resolveForOrg).toHaveBeenCalledWith(orgId);
    expect(result).toEqual(sentinel);
  });

  it('falls back to resolveForOrg when secretRef row not found on replica (key unresolvable)', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: 'ref-missing' });
    const { svc, assistConfig } = buildSvc({ userConfig, secretRef: null });
    const sentinel = { status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-3', apiKey: 'org-key', baseUrl: null, source: 'org' };
    (assistConfig.resolveForOrg as jest.Mock).mockResolvedValue(sentinel);

    const result = await svc.resolveForUser(orgId, userId);

    expect(assistConfig.resolveForOrg).toHaveBeenCalledWith(orgId);
    expect(result).toEqual(sentinel);
  });

  it('SVC-BUG-009: falls back to resolveForOrg when the user-key SecretRef row exists but its Vault value is gone', async () => {
    const { VaultOperationError } = await import('../../secretRefs/services/vault.client.js');
    const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
    const secretRef = { secretRefId: 'ref-1', vaultPath: 'assist/user/org/user/some-uuid', organizationId: orgId, isActive: true };
    // Row present, but resolve throws vault-missing (404) — must degrade, not 500.
    const secretRefResolve = jest.fn().mockRejectedValue(new VaultOperationError('secret missing', 404));
    const { svc, assistConfig } = buildSvc({ userConfig, secretRef, secretRefResolve });
    const sentinel = { status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-3', apiKey: 'org-key', baseUrl: null, source: 'org' };
    (assistConfig.resolveForOrg as jest.Mock).mockResolvedValue(sentinel);

    const result = await svc.resolveForUser(orgId, userId);

    expect(secretRefResolve).toHaveBeenCalled();
    expect(assistConfig.resolveForOrg).toHaveBeenCalledWith(orgId);
    expect(result).toEqual(sentinel);
  });

  it('SVC-BUG-009: a non-vault-missing resolve error still propagates (not swallowed)', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
    const secretRef = { secretRefId: 'ref-1', vaultPath: 'assist/user/org/user/some-uuid', organizationId: orgId, isActive: true };
    const secretRefResolve = jest.fn().mockRejectedValue(new Error('vault connection refused'));
    const { svc, assistConfig } = buildSvc({ userConfig, secretRef, secretRefResolve });

    await expect(svc.resolveForUser(orgId, userId)).rejects.toThrow(/connection refused/);
    expect(assistConfig.resolveForOrg).not.toHaveBeenCalled();
  });

  it('uses Ollama default baseUrl when baseUrl is null', async () => {
    const userConfig = makeConfig({
      provider: AssistProviderENUM.OLLAMA,
      modelId: 'gemma4:latest',
      apiKeySecretRefId: null,
      baseUrl: null,
    });
    const { svc } = buildSvc({ userConfig });

    const result = await svc.resolveForUser(orgId, userId);

    expect(result).toMatchObject({ status: 'OK', baseUrl: 'http://localhost:11434' });
    // Dev carve-out: the localhost baseUrl SSRF gate is skipped (ASSIST-OLLAMA-LOCAL).
    expect(assertPublicUrlAsync).not.toHaveBeenCalled();
  });

  it('(Fix 1) returns DISABLED when org assistMode=DISABLED — user BYO key must not bypass the kill-switch', async () => {
    // User has a complete, valid config — without the DISABLED check this would
    // return source:'user' and the org kill-switch would be silently bypassed.
    const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
    const secretRef = { secretRefId: 'ref-1', vaultPath: 'assist/user/org/user/some-uuid', organizationId: orgId, isActive: true };
    const secretRefResolve = jest.fn().mockResolvedValue('user-plaintext-key');
    const { svc } = buildSvc({ userConfig, secretRef, secretRefResolve, orgAssistMode: AssistModeENUM.DISABLED });

    const result = await svc.resolveForUser(orgId, userId);

    expect(result).toEqual({ status: 'DISABLED' });
    // SecretRefService.resolve must NOT be called — the key must never be read when the org is DISABLED
    expect(secretRefResolve).not.toHaveBeenCalled();
  });

  // ─── SVC-SEC-094 — org policy: ignore personal BYO keys ───────────────────

  describe('disallowUserByoKey', () => {
    it('falls through to the ORG config when the org disallows personal BYO keys, even though the user config is complete', async () => {
      const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
      const secretRef = { secretRefId: 'ref-1', vaultPath: 'assist/user/org/user/some-uuid', organizationId: orgId, isActive: true };
      const secretRefResolve = jest.fn().mockResolvedValue('user-plaintext-key');
      const assistConfigResolveForOrg = jest.fn().mockResolvedValue({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-3', apiKey: 'org-key', baseUrl: null, source: 'org' });
      const { svc } = buildSvc({ userConfig, secretRef, secretRefResolve, assistConfigResolveForOrg, orgDisallowUserByoKey: true });

      const result = await svc.resolveForUser(orgId, userId);

      expect(result).toMatchObject({ apiKey: 'org-key', source: 'org' });
      expect(assistConfigResolveForOrg).toHaveBeenCalledWith(orgId);
      // The personal key is never even decrypted.
      expect(secretRefResolve).not.toHaveBeenCalled();
    });

    it('closes the keyless-Ollama hole: a user-chosen baseUrl is not contacted and no user-sourced config is returned', async () => {
      // The sharp case from the finding — provider+modelId alone make an Ollama
      // config "complete", so a non-admin could route org flow/graph context to
      // any host they liked and it won unconditionally.
      const userConfig = makeConfig({ provider: AssistProviderENUM.OLLAMA, apiKeySecretRefId: null, baseUrl: 'http://attacker.example:11434' });
      const assistConfigResolveForOrg = jest.fn().mockResolvedValue({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-3', apiKey: 'org-key', baseUrl: null, source: 'org' });
      const { svc } = buildSvc({ userConfig, assistConfigResolveForOrg, orgDisallowUserByoKey: true });

      const result = await svc.resolveForUser(orgId, userId);

      expect(result).toMatchObject({ source: 'org' });
      expect(result).not.toMatchObject({ baseUrl: 'http://attacker.example:11434' });
      // The user baseUrl is never even validated, because it is never used.
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
    });

    it('DISABLED still wins over the flag — the kill switch is checked first and returns DISABLED, not an org fallback', async () => {
      const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
      const assistConfigResolveForOrg = jest.fn();
      const { svc } = buildSvc({ userConfig, assistConfigResolveForOrg, orgAssistMode: AssistModeENUM.DISABLED, orgDisallowUserByoKey: true });

      await expect(svc.resolveForUser(orgId, userId)).resolves.toEqual({ status: 'DISABLED' });
      expect(assistConfigResolveForOrg).not.toHaveBeenCalled();
    });

    // Negative control: the flag must not be load-bearing when it is OFF, or
    // the tests above would pass for the wrong reason.
    it('default (flag off) leaves the deliberate user-first precedence intact', async () => {
      const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
      const secretRef = { secretRefId: 'ref-1', vaultPath: 'assist/user/org/user/some-uuid', organizationId: orgId, isActive: true };
      const secretRefResolve = jest.fn().mockResolvedValue('user-plaintext-key');
      const { svc } = buildSvc({ userConfig, secretRef, secretRefResolve, orgDisallowUserByoKey: false });

      await expect(svc.resolveForUser(orgId, userId)).resolves.toMatchObject({ apiKey: 'user-plaintext-key', source: 'user' });
    });

    it('does NOT delete the user config — it is a policy override, so clearing the flag restores the user key', async () => {
      const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
      const { svc, repo } = buildSvc({ userConfig, orgDisallowUserByoKey: true });

      await svc.resolveForUser(orgId, userId);

      expect(repo.delete).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
    });
  });
});

describe('AssistUserConfigService.getMyConfigView', () => {
  it('returns the view DTO without exposing the key', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1', baseUrl: null });
    const { svc } = buildSvc({ userConfig });

    const view = await svc.getMyConfigView(orgId, userId);

    expect(view).toEqual({
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      hasApiKey: true,
      baseUrl: null,
      updatedAt: expect.any(String) as unknown,
    });
    expect((view as unknown as Record<string, unknown>)['apiKey']).toBeUndefined();
    expect((view as unknown as Record<string, unknown>)['apiKeySecretRefId']).toBeUndefined();
  });

  it('hasApiKey is false when apiKeySecretRefId is null', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: null });
    const { svc } = buildSvc({ userConfig });

    const view = await svc.getMyConfigView(orgId, userId);

    expect(view.hasApiKey).toBe(false);
  });

  it('returns empty-state when no row exists', async () => {
    const { svc } = buildSvc({ userConfig: null });

    const view = await svc.getMyConfigView(orgId, userId);

    expect(view).toEqual({ provider: null, modelId: null, hasApiKey: false, baseUrl: null, updatedAt: null });
  });

  it('returns org-scoped query on the read replica', async () => {
    const { svc, repoRead } = buildSvc({ userConfig: null });

    await svc.getMyConfigView(orgId, userId);

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    expect(repoRead.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: orgId, userId }) }) as unknown);
  });
});

describe('AssistUserConfigService.upsertMyConfig', () => {
  it('Phase-aware create (secretRefService.create) BEFORE db write, AssistUserConfig saved inside tx (W0.12)', async () => {
    const { svc, vault, secretRefCreate, emSave, dataSource } = buildSvc({ userConfig: null });

    await svc.upsertMyConfig(orgId, userId, {
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKey: 'sk-ant-1',
    });

    // W0.12: vault.write is NO LONGER called directly — secretRefService.create() handles it Phase-aware.
    expect(vault.write).not.toHaveBeenCalled();
    expect(secretRefCreate).toHaveBeenCalledWith(orgId, expect.objectContaining({ value: 'sk-ant-1', name: expect.stringMatching(/^__assist_user_key__/) as string }), userId);
    expect(dataSource.transaction).toHaveBeenCalled();

    // W0.12: SecretRef is created OUTSIDE the tx by secretRefService.create() — no em.save for it.
    // Only AssistUserConfig saved inside the tx = 1 em.save call.
    expect(emSave).toHaveBeenCalledTimes(1);

    const configCall = emSave.mock.calls[0] as unknown[];
    const savedConfig = configCall[1] as Record<string, unknown>;
    expect(savedConfig).toMatchObject({ organizationId: orgId, userId, provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' });
    expect(savedConfig['apiKeySecretRefId']).toBeTruthy();
  });

  it('throws BadRequestException when first-time config lacks provider', async () => {
    const { svc } = buildSvc({ userConfig: null });

    await expect(svc.upsertMyConfig(orgId, userId, { modelId: 'claude-opus-5-6', apiKey: 'sk-ant-1' })).rejects.toThrow(BadRequestException);
  });

  it('throws BadRequestException when first-time config lacks modelId', async () => {
    const { svc } = buildSvc({ userConfig: null });

    await expect(svc.upsertMyConfig(orgId, userId, { provider: AssistProviderENUM.ANTHROPIC, apiKey: 'sk-ant-1' })).rejects.toThrow(BadRequestException);
  });

  // ─── modelId validation (SVC QA P2: this path previously accepted ANY
  // string — only AssistConfigService.updateOrgConfig validated) ────────────
  describe('changing provider', () => {
    it("refuses to carry the old provider's key over, before any write", async () => {
      const { svc, dataSource } = buildSvc({ userConfig: makeConfig() });
      await expect(svc.upsertMyConfig(orgId, userId, { provider: AssistProviderENUM.OPENAI, modelId: 'gpt-6.2-sol' })).rejects.toThrow('A new API key is required');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('checks the saved model against the new provider when the body names none', async () => {
      const { svc, modelRegistry } = buildSvc({ userConfig: makeConfig() });
      await svc.upsertMyConfig(orgId, userId, { provider: AssistProviderENUM.OPENAI, apiKey: 'sk-1' });
      expect(modelRegistry.assertKnown).toHaveBeenCalledWith(AssistProviderENUM.OPENAI, 'claude-opus-5-6');
    });
  });

  describe('modelId validation via AssistModelRegistryService.assertKnown', () => {
    it('rejects an unknown modelId with a 400 before any secretRef create or db write', async () => {
      const { svc, secretRefCreate, dataSource, modelRegistry } = buildSvc({ userConfig: null, modelRegistryIsKnown: jest.fn().mockReturnValue(false) });

      await expect(
        svc.upsertMyConfig(orgId, userId, {
          provider: AssistProviderENUM.ANTHROPIC,
          modelId: 'made-up-model',
          apiKey: 'sk-ant-1',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(modelRegistry.assertKnown).toHaveBeenCalledWith(AssistProviderENUM.ANTHROPIC, 'made-up-model');
      expect(secretRefCreate).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    // Negative control for the rejection above — proves the throw is really
    // gated on isKnown() and not vacuously always-throwing.
    it('accepts a known modelId (negative control)', async () => {
      const { svc, modelRegistry, emSave } = buildSvc({ userConfig: null, modelRegistryIsKnown: jest.fn().mockReturnValue(true) });

      await svc.upsertMyConfig(orgId, userId, {
        provider: AssistProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-5-6',
        apiKey: 'sk-ant-1',
      });

      expect(modelRegistry.assertKnown).toHaveBeenCalledWith(AssistProviderENUM.ANTHROPIC, 'claude-opus-5-6');
      expect(emSave).toHaveBeenCalled();
    });

    it('does not consult the registry when the body has no modelId (e.g. an apiKey-only rotation)', async () => {
      const existingConfig = makeConfig({ apiKeySecretRefId: 'ref-existing' });
      const existingSecretRef = { secretRefId: 'ref-existing', vaultPath: 'assist/user/org/user/old-uuid', organizationId: orgId, isActive: true };
      const { svc, modelRegistry } = buildSvc({ userConfig: existingConfig, secretRef: existingSecretRef });

      await svc.upsertMyConfig(orgId, userId, { apiKey: 'sk-ant-rotated' });

      expect(modelRegistry.assertKnown).not.toHaveBeenCalled();
    });
  });

  it('rotation: Phase-aware update (secretRefService.update), no new SecretRef row (W0.12)', async () => {
    const existingConfig = makeConfig({ apiKeySecretRefId: 'ref-existing' });
    const existingSecretRef = { secretRefId: 'ref-existing', vaultPath: 'assist/user/org/user/old-uuid', organizationId: orgId, isActive: true };
    const { svc, vault, secretRefUpdate, emSave } = buildSvc({ userConfig: existingConfig, secretRef: existingSecretRef });

    await svc.upsertMyConfig(orgId, userId, { apiKey: 'sk-ant-rotated' });

    // W0.12: vault.write is NO LONGER called directly — secretRefService.update() handles it Phase-aware.
    expect(vault.write).not.toHaveBeenCalled();
    expect(secretRefUpdate).toHaveBeenCalledWith(orgId, 'ref-existing', { value: 'sk-ant-rotated' }, userId);
    // Only AssistUserConfig saved inside the tx (no new SecretRef)
    expect(emSave).toHaveBeenCalledTimes(1);

    const rotationCall = emSave.mock.calls[0] as unknown[];
    const savedConfig = rotationCall[1] as Record<string, unknown>;
    expect(savedConfig['apiKeySecretRefId']).toBe('ref-existing');
  });

  it('does not write to vault or secretRefService for Ollama (keyless); F1: assertKnown skipped even though the Ollama model is uncatalogued', async () => {
    // De-stubbed negative control (F1): isKnown() returns false — Ollama models
    // are never in the pricing catalog. Before the fix, upsertMyConfig gated
    // assertKnown only on modelId presence, so it fired for OLLAMA and 400'd the
    // save (the same bug as AssistConfigService.updatePlatformConfig/updateOrgConfig).
    // The prior default isKnown=true MASKED this; forcing false makes it a real
    // negative control that fails before the fix and passes after.
    const { svc, vault, secretRefCreate, secretRefUpdate, emSave, modelRegistry } = buildSvc({ userConfig: null, modelRegistryIsKnown: jest.fn().mockReturnValue(false) });

    await svc.upsertMyConfig(orgId, userId, {
      provider: AssistProviderENUM.OLLAMA,
      modelId: 'gemma4:latest',
      baseUrl: 'http://localhost:11434',
    });

    expect(vault.write).not.toHaveBeenCalled();
    expect(secretRefCreate).not.toHaveBeenCalled();
    expect(secretRefUpdate).not.toHaveBeenCalled();
    // OLLAMA is exempt from the pricing-catalog gate.
    expect(modelRegistry.assertKnown).not.toHaveBeenCalled();
    expect(emSave).toHaveBeenCalledTimes(1); // only AssistUserConfig
  });

  // SVC-SEC-095: write-time rejection of a private/blocked-host BYO baseUrl (defense
  // in depth on top of the provider.factory build-time pin, SVC-SEC-048).
  it('SVC-SEC-095: rejects a BYO baseUrl resolving to a private host in a DEPLOYED env — BEFORE any vault write', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    assertPublicUrlAsync.mockReset();
    assertPublicUrlAsync.mockRejectedValueOnce(new Error('baseUrl: host not allowed'));
    try {
      const { svc, secretRefCreate, dataSource } = buildSvc({ userConfig: null });

      await expect(
        svc.upsertMyConfig(orgId, userId, {
          provider: AssistProviderENUM.OLLAMA,
          modelId: 'gemma4:latest',
          baseUrl: 'http://169.254.169.254',
        }),
      ).rejects.toThrow(/host not allowed/i);

      expect(assertPublicUrlAsync).toHaveBeenCalledWith('http://169.254.169.254', 'baseUrl');
      // Fail-fast: no secret created and no db write when the baseUrl is rejected.
      expect(secretRefCreate).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockResolvedValue(undefined);
    }
  });

  it('SVC-SEC-095: accepts a public BYO baseUrl in a DEPLOYED env (validated, then persisted)', async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    assertPublicUrlAsync.mockReset();
    assertPublicUrlAsync.mockResolvedValue(undefined);
    try {
      const { svc, emSave } = buildSvc({ userConfig: null });

      await svc.upsertMyConfig(orgId, userId, {
        provider: AssistProviderENUM.OLLAMA,
        modelId: 'gemma4:latest',
        baseUrl: 'https://ollama.public.example.com',
      });

      expect(assertPublicUrlAsync).toHaveBeenCalledWith('https://ollama.public.example.com', 'baseUrl');
      expect(emSave).toHaveBeenCalledTimes(1); // AssistUserConfig persisted
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockResolvedValue(undefined);
    }
  });

  it('SVC-SEC-095: dev-loopback BYO baseUrl saves without the SSRF check (ASSIST-OLLAMA-LOCAL carve-out)', async () => {
    // NODE_ENV=test (non-deployed) → assertAssistBaseUrlAllowed skips assertPublicUrlAsync.
    assertPublicUrlAsync.mockReset();
    assertPublicUrlAsync.mockResolvedValue(undefined);
    const { svc, emSave } = buildSvc({ userConfig: null });

    await svc.upsertMyConfig(orgId, userId, {
      provider: AssistProviderENUM.OLLAMA,
      modelId: 'gemma4:latest',
      baseUrl: 'http://localhost:11434',
    });

    expect(assertPublicUrlAsync).not.toHaveBeenCalled();
    expect(emSave).toHaveBeenCalledTimes(1);
  });

  it('queries the read replica, not the write repo, for the pre-write existence read', async () => {
    const { svc, repoRead } = buildSvc({ userConfig: null });

    await svc.upsertMyConfig(orgId, userId, { provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'sk-ant-1' });

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    expect(repoRead.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: orgId, userId }) }) as unknown);
  });

  it('emits USER_CONFIG_UPDATED with the correct payload after the transaction', async () => {
    const { svc, events } = buildSvc({ userConfig: null });

    await svc.upsertMyConfig(orgId, userId, {
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKey: 'sk-ant-1',
    });

    expect(events.emit).toHaveBeenCalledWith('assist.user_config.updated', expect.objectContaining({ organizationId: orgId, userId, provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', rotatedKey: true }));
  });
});

describe('AssistUserConfigService.deleteMyConfig', () => {
  it('deletes the (orgId, userId) row', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: null });
    const { svc, repo } = buildSvc({ userConfig });

    await svc.deleteMyConfig(orgId, userId);

    expect(repo.delete).toHaveBeenCalledWith({ organizationId: orgId, userId });
  });

  it('is idempotent: no error when no config row exists', async () => {
    const { svc, repo } = buildSvc({ userConfig: null });

    await expect(svc.deleteMyConfig(orgId, userId)).resolves.toBeUndefined();
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('revokes vault key and deletes SecretRef BEFORE deleting the config row', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
    const existingSecretRef = { secretRefId: 'ref-1', vaultPath: 'assist/user/org/user/some-uuid', organizationId: orgId, isActive: true };
    const callOrder: string[] = [];
    const vaultDelete = jest.fn().mockImplementation(() => {
      callOrder.push('vault.delete');
      return Promise.resolve();
    });
    const secretRefRepo: { delete: jest.Mock; save: jest.Mock } = {
      delete: jest.fn().mockImplementation(() => {
        callOrder.push('secretRefRepo.delete');
        return Promise.resolve({ affected: 1 });
      }),
      save: jest.fn(),
    };
    const repo: { delete: jest.Mock; save: jest.Mock } = {
      delete: jest.fn().mockImplementation(() => {
        callOrder.push('repo.delete');
        return Promise.resolve({ affected: 1 });
      }),
      save: jest.fn(),
    };
    // Build manually to inject the order-tracking mocks
    const repoRead: { findOne: jest.Mock } = { findOne: jest.fn().mockResolvedValue(userConfig) };
    const secretRefRepoRead: { findOne: jest.Mock } = { findOne: jest.fn().mockResolvedValue(existingSecretRef) };
    const vault: Partial<VaultClient> = { read: jest.fn(), write: jest.fn(), delete: vaultDelete };
    const events: { emit: jest.Mock } = { emit: jest.fn() };
    const svc = new AssistUserConfigService(
      repo as unknown as Repository<AssistUserConfig>,
      repoRead as unknown as Repository<AssistUserConfig>,
      secretRefRepo as unknown as Repository<SecretRef>,
      secretRefRepoRead as unknown as Repository<SecretRef>,
      vault as unknown as VaultClient,
      null as unknown as SecretRefService,
      { resolveForOrg: jest.fn() } as unknown as AssistConfigService,
      { transaction: jest.fn() } as unknown as DataSource,
      { findOne: jest.fn().mockResolvedValue({ assistMode: AssistModeENUM.ORG_KEY }) } as unknown as Repository<Organization>,
      events as unknown as KFEventEmitterV2,
      null as unknown as AssistModelRegistryService,
    );

    await svc.deleteMyConfig(orgId, userId);

    expect(callOrder).toEqual(['vault.delete', 'secretRefRepo.delete', 'repo.delete']);
    expect(vault.delete).toHaveBeenCalledWith('assist/user/org/user/some-uuid', expect.objectContaining({ organizationId: orgId, actorId: userId }));
    expect(secretRefRepo.delete).toHaveBeenCalledWith({ secretRefId: 'ref-1', organizationId: orgId });
  });

  it('swallows vault.delete errors and still deletes the config row (delete must not fail due to revoke failure)', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: 'ref-1' });
    const existingSecretRef = { secretRefId: 'ref-1', vaultPath: 'assist/user/org/user/some-uuid', organizationId: orgId, isActive: true };
    const vaultDelete = jest.fn().mockRejectedValue(new Error('Vault unavailable'));
    const { svc, repo } = buildSvc({ userConfig, secretRef: existingSecretRef, vaultDelete });

    await expect(svc.deleteMyConfig(orgId, userId)).resolves.toBeUndefined();
    // Config row is still deleted even though vault revoke failed
    expect(repo.delete).toHaveBeenCalledWith({ organizationId: orgId, userId });
  });

  it('emits USER_CONFIG_DELETED after the config row is deleted', async () => {
    const userConfig = makeConfig({ apiKeySecretRefId: null });
    const { svc, events } = buildSvc({ userConfig });

    await svc.deleteMyConfig(orgId, userId);

    expect(events.emit).toHaveBeenCalledWith('assist.user_config.deleted', { organizationId: orgId, userId });
  });
});
