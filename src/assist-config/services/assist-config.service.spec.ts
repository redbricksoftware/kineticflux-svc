import { jest as jestEsm } from '@jest/globals';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { AssistModeENUM, AssistOrgConfig, AssistPlatformConfig, AssistProviderENUM, Organization, PermissionENUM, SecretRef } from '@kineticflux/shared-dto';
import { DataSource, Repository } from 'typeorm';
import type { AssistConfigService as AssistConfigServiceType } from './assist-config.service.js';
import type { AssistModelRegistryService } from './assist-model-registry.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { VaultOperationError, type VaultClient } from '../../secretRefs/services/vault.client.js';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';

// ── ESM mock: @kineticflux/shared-dto/network ────────────────────────────────
// Must be declared BEFORE the dynamic import of the SUT. The mock must include
// ALL exports that the module (and its transitive dependents such as fetchPinned)
// consume; otherwise jest's module graph throws "does not provide an export".
const assertPublicUrlAsync = jest.fn().mockResolvedValue(undefined);
jestEsm.unstable_mockModule('@kineticflux/shared-dto/network', () => ({
  assertPublicUrlAsync,
  assertPublicUrlSync: jest.fn().mockReturnValue(undefined),
  isBlockedIp: jest.fn().mockReturnValue(false),
  normalizeNumericHost: jest.fn((h: string) => h),
}));

// ── ESM mock: fetchPinned ─────────────────────────────────────────────────────
// listOllamaModels now uses fetchPinned (single-resolution SSRF-safe fetch) instead
// of assertPublicUrlAsync + fetch. The mock defaults to a pass-through that calls
// the consume callback with a 200 JSON response. Tests override it to simulate
// SSRF-blocked hosts (SsrfPolicyError) or non-JSON/error responses.
const fetchPinnedMock: jest.MockedFunction<typeof import('../../shared/network/fetchPinned.js').fetchPinned> = jest.fn();
class MockSsrfPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfPolicyError';
  }
}
// Default: successful fetch with empty models list
fetchPinnedMock.mockImplementation(async (_url, _init, consume) => {
  const fakeResp = new Response(JSON.stringify({ models: [] }), { status: 200 });
  return consume(fakeResp);
});
jestEsm.unstable_mockModule('../../shared/network/fetchPinned.js', () => ({
  fetchPinned: fetchPinnedMock,
  SsrfPolicyError: MockSsrfPolicyError,
}));

const { AssistConfigService, OLLAMA_PROBE_TIMEOUT_MS } = await import('./assist-config.service.js');

describe('AssistConfigService.validateModeTransition', () => {
  let svc: AssistConfigServiceType;
  beforeEach(() => {
    // Construct with nulls for deps we don't exercise here. The dispatch table
    // for transitions is pure — no repos, vault, or events touched.
    svc = new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<Organization>,
      null as unknown as KFEventEmitterV2,
      null as unknown as VaultClient,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      null as unknown as DataSource,
      null as unknown as SecretRefService,
      null as unknown as AssistModelRegistryService,
    );
  });

  const orgPerms = [PermissionENUM.ASSIST_ORG_CONFIGURE];
  const platformPerms = [PermissionENUM.ASSIST_PLATFORM_CONFIGURE, PermissionENUM.ASSIST_ORG_CONFIGURE];

  // Allowed for any actor (descents)
  test.each([
    [AssistModeENUM.PLATFORM_KEY, AssistModeENUM.ORG_KEY],
    [AssistModeENUM.PLATFORM_KEY, AssistModeENUM.DISABLED],
    [AssistModeENUM.ORG_KEY, AssistModeENUM.DISABLED],
  ])('org admin can transition %s → %s', (from, to) => {
    expect(() => svc.validateModeTransition(orgPerms, from, to)).not.toThrow();
  });

  // Disallowed for org admin (ascents)
  test.each([
    [AssistModeENUM.ORG_KEY, AssistModeENUM.PLATFORM_KEY],
    [AssistModeENUM.DISABLED, AssistModeENUM.ORG_KEY],
    [AssistModeENUM.DISABLED, AssistModeENUM.PLATFORM_KEY],
  ])('org admin CANNOT transition %s → %s', (from, to) => {
    expect(() => svc.validateModeTransition(orgPerms, from, to)).toThrow(ForbiddenException);
  });

  // Platform admin can do anything
  test.each([
    [AssistModeENUM.ORG_KEY, AssistModeENUM.PLATFORM_KEY],
    [AssistModeENUM.DISABLED, AssistModeENUM.PLATFORM_KEY],
    [AssistModeENUM.DISABLED, AssistModeENUM.ORG_KEY],
    [AssistModeENUM.PLATFORM_KEY, AssistModeENUM.DISABLED],
  ])('platform admin can transition %s → %s', (from, to) => {
    expect(() => svc.validateModeTransition(platformPerms, from, to)).not.toThrow();
  });

  it('treats from===to as a no-op', () => {
    expect(() => svc.validateModeTransition(orgPerms, AssistModeENUM.DISABLED, AssistModeENUM.DISABLED)).not.toThrow();
  });
});

describe('AssistConfigService.resolveForOrg', () => {
  const orgId = '00000000-0000-0000-0000-000000000001';

  function build({
    mode,
    platform,
    org,
    vaultRead = jest.fn().mockResolvedValue('plaintext-key'),
    // Phase-aware resolve mock for the ORG_KEY path (XC-secrets-F1). The
    // PLATFORM_KEY path still calls vault.read() directly (apiKeyVaultPath,
    // not a SecretRef row), so vaultRead is still needed for that branch.
    secretRefResolve = jest.fn().mockResolvedValue('plaintext-key'),
    secretRefById = jest.fn().mockResolvedValue({ vaultPath: 'foo' }),
  }: {
    mode: AssistModeENUM;
    platform: { apiKeyVaultPath: string | null; provider: AssistProviderENUM; modelId: string } | null;
    org: { apiKeySecretRefId: string | null; provider: AssistProviderENUM; modelId: string } | null;
    vaultRead?: jest.Mock;
    secretRefResolve?: jest.Mock;
    secretRefById?: jest.Mock;
  }) {
    const orgRepoRead = { findOne: jest.fn().mockResolvedValue({ assistMode: mode }) } as unknown as Repository<Organization>;
    const platformRepoRead = { findOne: jest.fn().mockResolvedValue(platform) } as unknown as Repository<AssistPlatformConfig>;
    const orgConfigRepoRead = { findOne: jest.fn().mockResolvedValue(org) } as unknown as Repository<AssistOrgConfig>;
    const secretRepoRead = { findOne: secretRefById } as unknown as Repository<SecretRef>;
    const vault = { read: vaultRead } as unknown as VaultClient;
    const secretRefService = { resolve: secretRefResolve } as unknown as SecretRefService;
    const svc = new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      platformRepoRead,
      null as unknown as Repository<AssistOrgConfig>,
      orgConfigRepoRead,
      orgRepoRead,
      null as unknown as KFEventEmitterV2,
      vault,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      null as unknown as DataSource,
      secretRefService,
      null as unknown as AssistModelRegistryService,
    );
    (svc as unknown as { secretRefRepoRead: unknown }).secretRefRepoRead = secretRepoRead;
    return svc;
  }

  const { ANTHROPIC, OLLAMA } = AssistProviderENUM;
  const key = (id: string | null, provider = ANTHROPIC) => ({ apiKeyVaultPath: id, apiKeySecretRefId: id, provider, modelId: 'm' });
  it.each([
    ['disabled', { mode: AssistModeENUM.DISABLED, org: key('k'), platform: key('k') }, 'disabled'],
    ['no platform row', { mode: AssistModeENUM.PLATFORM_KEY, org: key('k'), platform: null }, 'platform_not_configured'],
    ['no platform key', { mode: AssistModeENUM.PLATFORM_KEY, org: key('k'), platform: key(null) }, 'platform_not_configured'],
    ['a platform key', { mode: AssistModeENUM.PLATFORM_KEY, org: null, platform: key('k') }, null],
    ['no org row', { mode: AssistModeENUM.ORG_KEY, org: null, platform: key('k') }, 'org_not_configured'],
    ['no org key', { mode: AssistModeENUM.ORG_KEY, org: key(null), platform: key('k') }, 'org_not_configured'],
    ['a key whose secret was deleted', { mode: AssistModeENUM.ORG_KEY, org: key('k'), platform: null, secretRefById: jest.fn().mockResolvedValue(null) }, 'org_not_configured'],
    ['an org key', { mode: AssistModeENUM.ORG_KEY, org: key('k'), platform: null }, null],
    ['Ollama, which has no key', { mode: AssistModeENUM.ORG_KEY, org: key(null, OLLAMA), platform: null }, null],
  ])('availabilityForOrg says what resolveForOrg finds, and reads no key: %s', async (_what, rows, reason) => {
    const vaultRead = jest.fn().mockResolvedValue('k');
    const secretRefResolve = jest.fn().mockResolvedValue('k');
    const svc = build({ ...rows, vaultRead, secretRefResolve });
    await expect(svc.availabilityForOrg(orgId)).resolves.toEqual({ available: reason === null, reason });
    expect(vaultRead).not.toHaveBeenCalled();
    expect(secretRefResolve).not.toHaveBeenCalled();
    const { status } = await svc.resolveForOrg(orgId);
    expect(status).toBe(reason === null ? 'OK' : reason === 'disabled' ? 'DISABLED' : 'NOT_CONFIGURED');
  });

  it('returns DISABLED', async () => {
    const svc = build({ mode: AssistModeENUM.DISABLED, platform: null, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'DISABLED' });
  });

  it('returns NOT_CONFIGURED when PLATFORM_KEY but platform row missing', async () => {
    const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: null, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' });
  });

  it('returns NOT_CONFIGURED when PLATFORM_KEY but apiKeyVaultPath null', async () => {
    const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: { apiKeyVaultPath: null, provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' }, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' });
  });

  it('returns OK when PLATFORM_KEY and key set', async () => {
    const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: { apiKeyVaultPath: 'platform', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' }, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'plaintext-key', baseUrl: null, source: 'platform' });
  });

  it('returns NOT_CONFIGURED when ORG_KEY but org row missing', async () => {
    const svc = build({ mode: AssistModeENUM.ORG_KEY, platform: null, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'org_key_not_set' });
  });

  it('returns OK when ORG_KEY and key set — routes through SecretRefService.resolve (XC-secrets-F1)', async () => {
    const secretRefResolve = jest.fn().mockResolvedValue('plaintext-key');
    const svc = build({
      mode: AssistModeENUM.ORG_KEY,
      platform: null,
      org: { apiKeySecretRefId: 'sec-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
      secretRefResolve,
    });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'plaintext-key', baseUrl: null, source: 'org' });
    // Phase-aware resolve must be called with (orgId, secretRefId, callerContext).
    expect(secretRefResolve).toHaveBeenCalledWith(orgId, 'sec-1', 'assist-org-key');
  });

  it('returns OK for an ORG_KEY OpenAI config — same api-key path, provider=OPENAI (org-BYO Phase 2)', async () => {
    const secretRefResolve = jest.fn().mockResolvedValue('sk-openai-key');
    const svc = build({
      mode: AssistModeENUM.ORG_KEY,
      platform: null,
      org: { apiKeySecretRefId: 'sec-1', provider: AssistProviderENUM.OPENAI, modelId: 'gpt-6.2-sol' },
      secretRefResolve,
    });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'OK', provider: AssistProviderENUM.OPENAI, modelId: 'gpt-6.2-sol', apiKey: 'sk-openai-key', baseUrl: null, source: 'org' });
    expect(secretRefResolve).toHaveBeenCalledWith(orgId, 'sec-1', 'assist-org-key');
  });

  // ── Vault 404: pointer exists (DB row/path), but the value is gone from Vault
  //    (e.g. a dev-vault reset). This is a data-integrity mismatch, not an
  //    internal fault — degrade to NOT_CONFIGURED so the caller returns a clean
  //    503 "not configured" instead of an opaque 500 leaking "Vault".
  it('ORG_KEY: Vault 404 (row exists, value missing) → NOT_CONFIGURED, not a 500', async () => {
    const secretRefResolve = jest.fn().mockRejectedValue(new VaultOperationError('Vault READ failed (404)', 404));
    const svc = build({
      mode: AssistModeENUM.ORG_KEY,
      platform: null,
      org: { apiKeySecretRefId: 'sec-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
      secretRefResolve,
    });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'org_key_not_set' });
  });

  it('PLATFORM_KEY: Vault 404 (path set, value missing) → NOT_CONFIGURED, not a 500', async () => {
    const vaultRead = jest.fn().mockRejectedValue(new VaultOperationError('Vault READ failed (404)', 404));
    const svc = build({
      mode: AssistModeENUM.PLATFORM_KEY,
      platform: { apiKeyVaultPath: 'assist/platform/x', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
      org: null,
      vaultRead,
    });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' });
  });

  // Guard: a genuine Vault fault (outage/5xx) must NOT be masked as "not
  // configured" — only a 404 (missing value) degrades. This must stay green.
  it.each([
    ['a non-404 Vault error (e.g. 503 outage)', new VaultOperationError('Vault READ failed (503)', 503)],
    ['a 404 that is not about the value (svc-925-01)', new VaultOperationError('Vault transitDecrypt failed (404)', 404, 'other')],
  ])('ORG_KEY: %s still propagates', async (_label, err) => {
    const secretRefResolve = jest.fn().mockRejectedValue(err);
    const svc = build({
      mode: AssistModeENUM.ORG_KEY,
      platform: null,
      org: { apiKeySecretRefId: 'sec-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
      secretRefResolve,
    });
    await expect(svc.resolveForOrg(orgId)).rejects.toBeInstanceOf(VaultOperationError);
  });

  // F3: the Phase-2 read path (secretRefService.resolve → vault.kvReadVersion)
  // throws a NestJS NotFoundException (NOT a VaultOperationError) on a wiped KV
  // path. isVaultSecretMissing must recognize it so a Phase-2 org degrades to
  // NOT_CONFIGURED instead of surfacing a raw 404.
  it('ORG_KEY Phase-2: Vault KV missing (NotFoundException from kvReadVersion) → NOT_CONFIGURED, not a raw 404 (F3)', async () => {
    const secretRefResolve = jest.fn().mockRejectedValue(new NotFoundException('Vault has no data at the requested path'));
    const svc = build({
      mode: AssistModeENUM.ORG_KEY,
      platform: null,
      org: { apiKeySecretRefId: 'sec-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
      secretRefResolve,
    });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'org_key_not_set' });
  });

  // F3 scope guard (negative control): an UNRELATED NotFoundException — e.g.
  // resolve()'s own "SecretRef not found or inactive" — must NOT be mis-degraded
  // to NOT_CONFIGURED. Only the exact KV-missing message degrades. This must stay
  // green so the F3 widening never becomes a blanket 404-swallow.
  it('ORG_KEY: an unrelated NotFoundException still propagates — not mis-degraded to NOT_CONFIGURED (F3 scope)', async () => {
    const secretRefResolve = jest.fn().mockRejectedValue(new NotFoundException('SecretRef sec-1 not found or inactive'));
    const svc = build({
      mode: AssistModeENUM.ORG_KEY,
      platform: null,
      org: { apiKeySecretRefId: 'sec-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' },
      secretRefResolve,
    });
    await expect(svc.resolveForOrg(orgId)).rejects.toBeInstanceOf(NotFoundException);
  });

  // ── SVC-SEC-165: resolveForPlatform — the platform-controlled config the
  //    community-template LLM secret-screen runs against. Reads the platform row
  //    DIRECTLY, ignoring any caller org's assistMode, so a hostile publisher
  //    cannot influence the screen via their own ORG_KEY/Ollama config.
  describe('resolveForPlatform', () => {
    it('reads the platform config row directly and returns OK, ignoring the caller org assistMode', async () => {
      // Even with the "current org" DISABLED, resolveForPlatform resolves the
      // platform key — it never consults org.assistMode.
      const svc = build({ mode: AssistModeENUM.DISABLED, platform: { apiKeyVaultPath: 'platform', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' }, org: null });
      await expect(svc.resolveForPlatform()).resolves.toEqual({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'plaintext-key', baseUrl: null, source: 'platform' });
    });

    it('returns NOT_CONFIGURED when the platform row is missing', async () => {
      const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: null, org: null });
      await expect(svc.resolveForPlatform()).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' });
    });

    it('returns NOT_CONFIGURED when the platform apiKeyVaultPath is null', async () => {
      const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: { apiKeyVaultPath: null, provider: AssistProviderENUM.ANTHROPIC, modelId: 'm' }, org: null });
      await expect(svc.resolveForPlatform()).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' });
    });

    it('audits the platform-key Vault read with organizationId=null (org-agnostic platform read)', async () => {
      const vaultRead = jest.fn().mockResolvedValue('plaintext-key');
      const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: { apiKeyVaultPath: 'assist/platform/x', provider: AssistProviderENUM.ANTHROPIC, modelId: 'm' }, org: null, vaultRead });
      await svc.resolveForPlatform();
      expect(vaultRead).toHaveBeenCalledWith('assist/platform/x', expect.objectContaining({ organizationId: null, actorId: 'assist-platform-resolver' }));
    });

    it('Vault 404 (path set, value missing) → NOT_CONFIGURED, not a 500', async () => {
      const vaultRead = jest.fn().mockRejectedValue(new VaultOperationError('Vault READ failed (404)', 404));
      const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: { apiKeyVaultPath: 'assist/platform/x', provider: AssistProviderENUM.ANTHROPIC, modelId: 'm' }, org: null, vaultRead });
      await expect(svc.resolveForPlatform()).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' });
    });

    it('does NOT route through secretRefService (platform keys have no per-org Transit key)', async () => {
      const secretRefResolve = jest.fn();
      const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: { apiKeyVaultPath: 'assist/platform/x', provider: AssistProviderENUM.ANTHROPIC, modelId: 'm' }, org: null, secretRefResolve });
      await svc.resolveForPlatform();
      expect(secretRefResolve).not.toHaveBeenCalled();
    });
  });
});

describe('AssistConfigService.updatePlatformConfig', () => {
  const actorUserId = 'user-1';
  const actorPerms = [PermissionENUM.ASSIST_PLATFORM_CONFIGURE];

  function buildSvc({ existing }: { existing: AssistPlatformConfig | null }) {
    const platformRepo = {
      findOne: jest.fn().mockResolvedValue(existing),
      save: jest.fn().mockImplementation((e: AssistPlatformConfig) => Promise.resolve(e)),
    };
    const dataSource = {
      transaction: (fn: (em: unknown) => Promise<unknown>) => fn({ findOne: () => Promise.resolve(existing), save: (_e: unknown, v: AssistPlatformConfig) => platformRepo.save(v) as Promise<unknown> }),
    };
    const platformRepoRead: { findOne: jest.Mock } = { findOne: jest.fn().mockResolvedValue(existing) };
    const events: { emit: jest.Mock } = { emit: jest.fn() };
    const vault: { write: jest.Mock; read: jest.Mock; kvDeleteMetadata: jest.Mock } = {
      write: jest.fn().mockResolvedValue(undefined),
      read: jest.fn().mockResolvedValue('plaintext-key'),
      // F4: best-effort purge of a superseded platform key on switch-to-OLLAMA.
      kvDeleteMetadata: jest.fn().mockResolvedValue(undefined),
    };
    // Defaults to "every modelId is known" so the many pre-existing tests in
    // this describe block (real historical model ids like 'claude-opus-5-6')
    // don't need to know about the registry at all. The modelId-validation
    // tests below override isKnown explicitly. assertKnown mirrors the real
    // implementation so it actually throws on isKnown()===false.
    const modelRegistry: { isKnown: jest.Mock; assertKnown: jest.Mock } = {
      isKnown: jest.fn().mockReturnValue(true),
      assertKnown: jest.fn(),
    };
    modelRegistry.assertKnown.mockImplementation((_provider: AssistProviderENUM, modelId: string) => {
      if (!(modelRegistry.isKnown(modelId) as boolean)) {
        throw new BadRequestException(`Unknown Assist modelId '${modelId}' — not present in the pricing catalog`);
      }
    });
    return {
      svc: new AssistConfigService(
        platformRepo as unknown as Repository<AssistPlatformConfig>,
        platformRepoRead as unknown as Repository<AssistPlatformConfig>,
        null as unknown as Repository<AssistOrgConfig>,
        null as unknown as Repository<AssistOrgConfig>,
        null as unknown as Repository<Organization>,
        events as unknown as KFEventEmitterV2,
        vault as unknown as VaultClient,
        null as unknown as Repository<SecretRef>,
        null as unknown as Repository<SecretRef>,
        null as unknown as Repository<Organization>,
        dataSource as unknown as DataSource,
        null as unknown as SecretRefService,
        modelRegistry as unknown as AssistModelRegistryService,
      ),
      events,
      vault,
      platformRepo,
      platformRepoRead,
      modelRegistry,
    };
  }

  it('creates the singleton row when missing', async () => {
    const { svc, vault, platformRepo } = buildSvc({ existing: null });
    await svc.updatePlatformConfig(actorUserId, actorPerms, {
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKey: 'sk-ant-1',
    });
    expect(vault.write).toHaveBeenCalledWith(expect.any(String), 'sk-ant-1', expect.any(Object));
    expect(platformRepo.save).toHaveBeenCalled();
  });

  it('rotates: writes new value at SAME vaultPath when key already set', async () => {
    const existing = { assistPlatformConfigId: 'p-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKeyVaultPath: 'assist/platform' } as AssistPlatformConfig;
    const { svc, vault } = buildSvc({ existing });
    await svc.updatePlatformConfig(actorUserId, actorPerms, { apiKey: 'sk-ant-2' });
    expect(vault.write).toHaveBeenCalledWith('assist/platform', 'sk-ant-2', expect.any(Object));
  });

  it('does not write to vault when apiKey is omitted', async () => {
    const existing = { assistPlatformConfigId: 'p-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKeyVaultPath: 'assist/platform' } as AssistPlatformConfig;
    const { svc, vault } = buildSvc({ existing });
    await svc.updatePlatformConfig(actorUserId, actorPerms, { modelId: 'claude-sonnet-5-6' });
    expect(vault.write).not.toHaveBeenCalled();
  });

  it('emits assist.platform_config.updated', async () => {
    const { svc, events } = buildSvc({ existing: null });
    await svc.updatePlatformConfig(actorUserId, actorPerms, { provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKey: 'sk-ant-1' });
    expect(events.emit).toHaveBeenCalledWith('assist.platform_config.updated', expect.objectContaining({ updatedByUserId: actorUserId }));
  });

  it('rejects when actor lacks ASSIST_PLATFORM_CONFIGURE', async () => {
    const { svc } = buildSvc({ existing: null });
    await expect(svc.updatePlatformConfig(actorUserId, [], { apiKey: 'sk-ant-1' })).rejects.toThrow(ForbiddenException);
  });

  // F2/F6: a first-time platform PATCH that supplies an apiKey but no modelId
  // must 400 BEFORE vault.write commits the secret — otherwise the (uncommitted)
  // key is orphaned in Vault. This is the negative test the misordered
  // write-before-validate path never had.
  it('F2: first-time platform PATCH with apiKey but no modelId throws 400 BEFORE any Vault write (no orphan)', async () => {
    const { svc, vault, platformRepo } = buildSvc({ existing: null });
    await expect(svc.updatePlatformConfig(actorUserId, actorPerms, { apiKey: 'sk-ant-orphan' })).rejects.toThrow(BadRequestException);
    expect(vault.write).not.toHaveBeenCalled();
    expect(platformRepo.save).not.toHaveBeenCalled();
  });

  // F4: switching an existing platform config to OLLAMA nulls the apiKeyVaultPath
  // and purges the superseded key from Vault (best-effort, after the row saves).
  it('F4: switching platform config to OLLAMA nulls apiKeyVaultPath and purges the superseded key', async () => {
    const existing = { assistPlatformConfigId: 'p-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKeyVaultPath: 'assist/platform/old' } as AssistPlatformConfig;
    const { svc, vault, platformRepo } = buildSvc({ existing });
    await svc.updatePlatformConfig(actorUserId, actorPerms, { provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', baseUrl: 'http://localhost:11434' });
    expect(platformRepo.save).toHaveBeenCalledWith(expect.objectContaining({ apiKeyVaultPath: null }));
    expect(vault.kvDeleteMetadata).toHaveBeenCalledWith('assist/platform/old', expect.any(Object));
  });

  it('reads existing config from the read replica, not the write repo (#13c)', async () => {
    const existing = { assistPlatformConfigId: 'p-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKeyVaultPath: 'assist/platform' } as AssistPlatformConfig;
    const { svc, platformRepo, platformRepoRead } = buildSvc({ existing });

    await svc.updatePlatformConfig(actorUserId, actorPerms, { modelId: 'claude-sonnet-5-6' });

    expect(platformRepoRead.findOne).toHaveBeenCalled();
    expect(platformRepo.findOne).not.toHaveBeenCalled();
  });

  // ─── modelId validation (SVC QA P2: this path previously accepted ANY
  // string — only updateOrgConfig validated) ─────────────────────────────
  describe('changing provider', () => {
    const existing = { assistPlatformConfigId: 'p-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKeyVaultPath: 'assist/platform' } as AssistPlatformConfig;

    it("refuses to carry the old provider's key over, before any write", async () => {
      const { svc, vault, platformRepo } = buildSvc({ existing });
      await expect(svc.updatePlatformConfig(actorUserId, actorPerms, { provider: AssistProviderENUM.OPENAI, modelId: 'gpt-6.2-sol' })).rejects.toThrow('A new API key is required');
      expect(vault.write).not.toHaveBeenCalled();
      expect(platformRepo.save).not.toHaveBeenCalled();
    });

    it('checks the saved model against the new provider when the body names none', async () => {
      const { svc, modelRegistry } = buildSvc({ existing });
      await svc.updatePlatformConfig(actorUserId, actorPerms, { provider: AssistProviderENUM.OPENAI, apiKey: 'sk-1' });
      expect(modelRegistry.assertKnown).toHaveBeenCalledWith(AssistProviderENUM.OPENAI, 'claude-opus-5-6');
    });
  });

  describe('modelId validation via AssistModelRegistryService.assertKnown', () => {
    it('rejects an unknown modelId with a 400 before any Vault write or save', async () => {
      const { svc, modelRegistry, vault, platformRepo } = buildSvc({ existing: null });
      modelRegistry.isKnown.mockReturnValue(false);

      await expect(
        svc.updatePlatformConfig(actorUserId, actorPerms, {
          provider: AssistProviderENUM.ANTHROPIC,
          modelId: 'made-up-model',
          apiKey: 'sk-ant-1',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(modelRegistry.assertKnown).toHaveBeenCalledWith(AssistProviderENUM.ANTHROPIC, 'made-up-model');
      expect(vault.write).not.toHaveBeenCalled();
      expect(platformRepo.save).not.toHaveBeenCalled();
    });

    // Negative control for the rejection above — proves the throw is really
    // gated on isKnown() and not vacuously always-throwing.
    it('accepts a known modelId (negative control)', async () => {
      const { svc, modelRegistry, platformRepo } = buildSvc({ existing: null });
      modelRegistry.isKnown.mockReturnValue(true);

      await svc.updatePlatformConfig(actorUserId, actorPerms, {
        provider: AssistProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-5-6',
        apiKey: 'sk-ant-1',
      });

      expect(modelRegistry.assertKnown).toHaveBeenCalledWith(AssistProviderENUM.ANTHROPIC, 'claude-opus-5-6');
      expect(platformRepo.save).toHaveBeenCalled();
    });

    it('does not consult the registry when the body has no modelId (e.g. an apiKey-only rotation)', async () => {
      const existing = { assistPlatformConfigId: 'p-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKeyVaultPath: 'assist/platform' } as AssistPlatformConfig;
      const { svc, modelRegistry } = buildSvc({ existing });

      await svc.updatePlatformConfig(actorUserId, actorPerms, { apiKey: 'sk-ant-2' });

      expect(modelRegistry.assertKnown).not.toHaveBeenCalled();
    });
  });

  // ─── F2: write-time SSRF validation of an admin-supplied Ollama baseUrl
  // (parity with AssistUserConfigService.upsertMyConfig / SVC-SEC-095) ───────
  describe('baseUrl write-time SSRF validation (F2)', () => {
    it('rejects a private/blocked-host Ollama baseUrl in a DEPLOYED env BEFORE any vault write or save', async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockRejectedValueOnce(new Error('baseUrl: host not allowed'));
      try {
        const { svc, vault, platformRepo } = buildSvc({ existing: null });
        await expect(
          svc.updatePlatformConfig(actorUserId, actorPerms, {
            provider: AssistProviderENUM.OLLAMA,
            modelId: 'gemma4:latest',
            baseUrl: 'http://169.254.169.254',
          }),
        ).rejects.toThrow(/host not allowed/i);
        expect(assertPublicUrlAsync).toHaveBeenCalledWith('http://169.254.169.254', 'baseUrl');
        expect(vault.write).not.toHaveBeenCalled();
        expect(platformRepo.save).not.toHaveBeenCalled();
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
        assertPublicUrlAsync.mockReset();
        assertPublicUrlAsync.mockResolvedValue(undefined);
      }
    });

    it('accepts a public Ollama baseUrl in a DEPLOYED env (validated, then persisted)', async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockResolvedValue(undefined);
      try {
        const { svc, platformRepo } = buildSvc({ existing: null });
        await svc.updatePlatformConfig(actorUserId, actorPerms, {
          provider: AssistProviderENUM.OLLAMA,
          modelId: 'gemma4:latest',
          baseUrl: 'https://ollama.public.example.com',
        });
        expect(assertPublicUrlAsync).toHaveBeenCalledWith('https://ollama.public.example.com', 'baseUrl');
        expect(platformRepo.save).toHaveBeenCalled();
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
        assertPublicUrlAsync.mockReset();
        assertPublicUrlAsync.mockResolvedValue(undefined);
      }
    });

    it('dev-loopback Ollama baseUrl saves without the SSRF check (ASSIST-OLLAMA-LOCAL carve-out)', async () => {
      // NODE_ENV=test (non-deployed) → assertAssistBaseUrlAllowed skips assertPublicUrlAsync.
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockResolvedValue(undefined);
      const { svc, platformRepo } = buildSvc({ existing: null });
      await svc.updatePlatformConfig(actorUserId, actorPerms, {
        provider: AssistProviderENUM.OLLAMA,
        modelId: 'gemma4:latest',
        baseUrl: 'http://localhost:11434',
      });
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
      expect(platformRepo.save).toHaveBeenCalled();
    });
  });
});

// ── F4: hasApiKey must reflect the effective provider, not a stale key pointer ──
describe('AssistConfigService.getPlatformConfigView', () => {
  function build(cfg: Partial<AssistPlatformConfig> | null) {
    const platformRepoRead = { findOne: jest.fn().mockResolvedValue(cfg) } as unknown as Repository<AssistPlatformConfig>;
    return new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      platformRepoRead,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<Organization>,
      null as unknown as KFEventEmitterV2,
      null as unknown as VaultClient,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      null as unknown as DataSource,
      null as unknown as SecretRefService,
      null as unknown as AssistModelRegistryService,
    );
  }

  it('F4: an OLLAMA platform config reports hasApiKey:false even with a stale apiKeyVaultPath', async () => {
    const svc = build({ provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', apiKeyVaultPath: 'assist/platform/stale', baseUrl: 'http://localhost:11434' });
    const view = await svc.getPlatformConfigView();
    expect(view.hasApiKey).toBe(false);
  });

  // Negative control: a keyed non-OLLAMA config still reports hasApiKey:true, so
  // the F4 guard is really about the provider and not vacuously always-false.
  it('a non-OLLAMA platform config with a key still reports hasApiKey:true', async () => {
    const svc = build({ provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKeyVaultPath: 'assist/platform', baseUrl: null });
    const view = await svc.getPlatformConfigView();
    expect(view.hasApiKey).toBe(true);
  });
});

describe('AssistConfigService.updateOrgConfig', () => {
  const orgId = 'org-1';
  const actorUserId = 'user-1';

  function buildSvc({
    currentMode,
    existingOrgConfig,
    existingSecretRef,
    currentDisallowUserByoKey = false,
  }: {
    currentMode: AssistModeENUM;
    existingOrgConfig: AssistOrgConfig | null;
    existingSecretRef: { secretRefId: string; vaultPath: string } | null;
    currentDisallowUserByoKey?: boolean;
  }) {
    const organizationRepo: { findOne: jest.Mock; update: jest.Mock } = {
      findOne: jest.fn().mockResolvedValue({ organizationId: orgId, assistMode: currentMode, assistDisallowUserByoKey: currentDisallowUserByoKey }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    // orgRepoRead: read replica for AssistOrgConfig pre-write reads (AS1 W10).
    const orgRepoRead: { findOne: jest.Mock } = {
      findOne: jest.fn().mockResolvedValue(existingOrgConfig),
    };
    // secretRefRepoRead: read replica for SecretRef pre-write reads (AS1 W10).
    const secretRefRepoRead: { findOne: jest.Mock } = {
      findOne: jest.fn().mockResolvedValue(existingSecretRef),
    };
    const events: { emit: jest.Mock } = { emit: jest.fn() };
    const vault: { write: jest.Mock } = {
      write: jest.fn().mockResolvedValue('assist/org/x'),
    };
    // dataSource.transaction mock: calls the callback with a mock EntityManager
    // whose save() returns the entity passed (with a synthetic secretRefId when
    // saving a new SecretRef). This covers the AS1 atomicity requirement.
    const emSave = jest.fn().mockImplementation((_Entity: unknown, entity: { secretRefId?: string }) => Promise.resolve({ ...entity, secretRefId: entity.secretRefId ?? 'new-ref' }));
    const emUpdate = jest.fn().mockResolvedValue({ affected: 1 });
    const dataSource = {
      transaction: jest.fn().mockImplementation((fn: (em: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock }) => Promise<unknown>) => fn({ findOne: jest.fn().mockResolvedValue(existingOrgConfig), save: emSave, update: emUpdate })),
    };
    // W0.12: SecretRefService mocks for Phase-aware create + update paths.
    // create() simulates inserting the row outside the transaction (as the real impl does).
    const secretRefCreateFn = jest
      .fn()
      .mockImplementation((_orgId: string, dto: { name: string; kind: string; value: string }) =>
        Promise.resolve({ secretRefId: 'new-ref', organizationId: orgId, name: dto.name, kind: dto.kind, vaultPath: `orgs/${orgId}/new-ref`, migrationState: 'PHASE2', wrappedDek: 'wrapped', isActive: true }),
      );
    const secretRefUpdateFn = jest.fn().mockResolvedValue(undefined);
    // F4: revoke of a superseded ORG_KEY secret on switch-to-OLLAMA.
    const secretRefSoftDeleteFn = jest.fn().mockResolvedValue({ hardDeleted: true });
    const secretRefService: Partial<SecretRefService> = {
      create: secretRefCreateFn,
      update: secretRefUpdateFn,
      softDelete: secretRefSoftDeleteFn,
    };
    // Defaults to "every modelId is known" so the many pre-existing tests in
    // this describe block (which use real historical model ids like
    // 'claude-opus-5-6') don't need to know about the registry at all. The two
    // modelId-validation tests below override isKnown explicitly. assertKnown
    // mirrors the real implementation so it actually throws on isKnown()===false.
    const modelRegistry: { isKnown: jest.Mock; assertKnown: jest.Mock } = {
      isKnown: jest.fn().mockReturnValue(true),
      assertKnown: jest.fn(),
    };
    modelRegistry.assertKnown.mockImplementation((_provider: AssistProviderENUM, modelId: string) => {
      if (!(modelRegistry.isKnown(modelId) as boolean)) {
        throw new BadRequestException(`Unknown Assist modelId '${modelId}' — not present in the pricing catalog`);
      }
    });
    const svc = new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      orgRepoRead as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<Organization>,
      events as unknown as KFEventEmitterV2,
      vault as unknown as VaultClient,
      secretRefRepoRead as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      dataSource as unknown as import('typeorm').DataSource,
      secretRefService as unknown as SecretRefService,
      modelRegistry as unknown as AssistModelRegistryService,
    );
    (svc as unknown as { organizationRepo: unknown }).organizationRepo = organizationRepo;
    return { svc, events, vault, orgRepoRead, secretRefRepoRead, organizationRepo, emSave, emUpdate, dataSource, secretRefCreateFn, secretRefUpdateFn, secretRefSoftDeleteFn, modelRegistry };
  }

  it('descent transition (PLATFORM_KEY → DISABLED) is allowed for org admin and emits mode.changed', async () => {
    const { svc, events, organizationRepo } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { mode: AssistModeENUM.DISABLED });
    expect(organizationRepo.update).toHaveBeenCalledWith({ organizationId: orgId }, { assistMode: AssistModeENUM.DISABLED });
    expect(events.emit).toHaveBeenCalledWith('assist.mode.changed', expect.objectContaining({ from: AssistModeENUM.PLATFORM_KEY, to: AssistModeENUM.DISABLED, orgId, actorUserId }));
  });

  it('ascent transition (DISABLED → ORG_KEY) is rejected for org admin', async () => {
    const { svc } = buildSvc({ currentMode: AssistModeENUM.DISABLED, existingOrgConfig: null, existingSecretRef: null });
    await expect(svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { mode: AssistModeENUM.ORG_KEY })).rejects.toThrow(ForbiddenException);
  });

  it('rejects provider/model/apiKey when target mode is not ORG_KEY', async () => {
    const { svc } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });
    await expect(svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { mode: AssistModeENUM.DISABLED, apiKey: 'sk-ant-1' })).rejects.toThrow(BadRequestException);
  });

  // ─── F1/F6 (the wedge): validate-before-secret-write ─────────────────────
  // A first-time ORG_KEY PATCH with ONLY an apiKey (no provider/modelId) must
  // 400 BEFORE secretRefService.create() commits the secret. When the check ran
  // AFTER the write, the secret was created+committed then the 400 threw —
  // orphaning it — and the corrected retry 409-collided on the same
  // `__assist_org_key__` name, permanently wedging ORG_KEY setup.
  it('F1: first-time ORG_KEY PATCH with ONLY apiKey (no provider/modelId) throws 400 and NEVER creates the secret (no orphan)', async () => {
    const { svc, secretRefCreateFn, secretRefUpdateFn, vault, dataSource } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig: null, existingSecretRef: null });
    await expect(svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { apiKey: 'sk-ant-orphan' })).rejects.toThrow(BadRequestException);
    // The load-bearing assertion: no secret was written before the throw, so the
    // corrected retry no longer 409-collides.
    expect(secretRefCreateFn).not.toHaveBeenCalled();
    expect(secretRefUpdateFn).not.toHaveBeenCalled();
    expect(vault.write).not.toHaveBeenCalled();
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  // ─── F4: switch-to-OLLAMA clears + revokes a stale key pointer ────────────
  it('F4: switching an existing ORG_KEY config to OLLAMA nulls apiKeySecretRefId and revokes the superseded SecretRef', async () => {
    const existingOrgConfig = { organizationId: orgId, apiKeySecretRefId: 'ref-old', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', baseUrl: null } as AssistOrgConfig;
    const existingSecretRef = { secretRefId: 'ref-old', vaultPath: 'assist/org/orig' };
    const { svc, emSave, secretRefSoftDeleteFn } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
      provider: AssistProviderENUM.OLLAMA,
      modelId: 'gemma4:latest',
      baseUrl: 'http://localhost:11434',
    });
    // The saved config carries no key pointer for an OLLAMA provider.
    expect(emSave).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ apiKeySecretRefId: null }));
    // The superseded key is revoked (best-effort, after commit).
    expect(secretRefSoftDeleteFn).toHaveBeenCalledWith(orgId, 'ref-old', actorUserId);
  });

  // ─── F5: no spurious re-save / emit on a no-op ORG_KEY PATCH ──────────────
  it('F5: a no-op ORG_KEY PATCH ({}) neither re-saves the config row nor emits org_config.updated', async () => {
    const existingOrgConfig = { organizationId: orgId, apiKeySecretRefId: 'ref-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', baseUrl: null } as AssistOrgConfig;
    const existingSecretRef = { secretRefId: 'ref-1', vaultPath: 'assist/org/orig' };
    const { svc, events, emSave } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {});
    // No config field changed → the row is NOT re-saved (no updatedAt bump) …
    expect(emSave).not.toHaveBeenCalled();
    // … and no spurious event (which previously carried undefined provider/modelId).
    expect(events.emit).not.toHaveBeenCalledWith('assist.org_config.updated', expect.anything());
  });

  it('F5: an autonomy-only ORG_KEY PATCH does not re-save the config row nor emit org_config.updated', async () => {
    const existingOrgConfig = { organizationId: orgId, apiKeySecretRefId: 'ref-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', baseUrl: null } as AssistOrgConfig;
    const existingSecretRef = { secretRefId: 'ref-1', vaultPath: 'assist/org/orig' };
    const { svc, events, emSave } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });
    (svc as unknown as { orgConfigRepo: { update: jest.Mock } }).orgConfigRepo = { update: jest.fn().mockResolvedValue({ affected: 1 }) };
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { autonomyMaxSelfDrivenRuns: 7 });
    // The autonomy cap is persisted via orgConfigRepo.update — but the config row
    // itself is not re-saved through the transaction, and no config-updated event fires.
    expect(emSave).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalledWith('assist.org_config.updated', expect.anything());
    expect((svc as unknown as { orgConfigRepo: { update: jest.Mock } }).orgConfigRepo.update).toHaveBeenCalled();
  });

  // Negative control for F5: a REAL config change still saves and emits.
  it('F5: a real ORG_KEY config change (new modelId) still saves the row and emits org_config.updated', async () => {
    const existingOrgConfig = { organizationId: orgId, apiKeySecretRefId: 'ref-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', baseUrl: null } as AssistOrgConfig;
    const existingSecretRef = { secretRefId: 'ref-1', vaultPath: 'assist/org/orig' };
    const { svc, events, emSave } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { modelId: 'claude-sonnet-5-6' });
    expect(emSave).toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalledWith('assist.org_config.updated', expect.objectContaining({ modelId: 'claude-sonnet-5-6' }));
  });

  it('first-time ORG_KEY: Phase-aware create (secretRefService.create) + org mode + AssistOrgConfig in transaction (W0.12)', async () => {
    const { svc, vault, secretRefCreateFn, emSave, emUpdate, dataSource } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
      mode: AssistModeENUM.ORG_KEY,
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKey: 'sk-ant-1',
    });
    // W0.12: vault.write is NO LONGER called directly — secretRefService.create() handles it Phase-aware.
    expect(vault.write).not.toHaveBeenCalled();
    expect(secretRefCreateFn).toHaveBeenCalledWith(orgId, expect.objectContaining({ value: 'sk-ant-1' }), actorUserId);
    // All DB writes happen inside the transaction (AS1 atomicity + Fix 7).
    expect(dataSource.transaction).toHaveBeenCalled();
    // Organization (mode) + AssistOrgConfig = 2 writes inside the tx.
    // SecretRef row is created OUTSIDE the tx by secretRefService.create() — no em.save for it.
    expect(emUpdate).toHaveBeenCalledWith(Organization, { organizationId: orgId }, { assistMode: AssistModeENUM.ORG_KEY });
    expect(emSave).toHaveBeenCalledTimes(1);
  });

  it('first-time ORG_KEY: pre-write reads use read replicas, not write repos (AS1 W10)', async () => {
    const { svc, orgRepoRead, secretRefRepoRead } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
      mode: AssistModeENUM.ORG_KEY,
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKey: 'sk-ant-1',
    });
    expect(orgRepoRead.findOne).toHaveBeenCalled();
    // No existing config → secretRefRepoRead not called (no existing secretRefId).
    expect(secretRefRepoRead.findOne).not.toHaveBeenCalled();
  });

  // ─── modelId validation (previously accepted unvalidated) ─────────────────
  describe('changing provider', () => {
    const existingOrgConfig = { organizationId: orgId, apiKeySecretRefId: 'ref-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', baseUrl: null } as AssistOrgConfig;
    const existingSecretRef = { secretRefId: 'ref-1', vaultPath: 'assist/org/x' };

    it("refuses to carry the old provider's key over, before any write", async () => {
      const { svc, dataSource } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });
      await expect(svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { provider: AssistProviderENUM.OPENAI, modelId: 'gpt-6.2-sol' })).rejects.toThrow('A new API key is required');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('checks the saved model against the new provider when the body names none', async () => {
      const { svc, modelRegistry } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });
      await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { provider: AssistProviderENUM.OPENAI, apiKey: 'sk-1' });
      expect(modelRegistry.assertKnown).toHaveBeenCalledWith(AssistProviderENUM.OPENAI, 'claude-opus-5-6');
    });

    it('refuses a change of the provider without a model when none is stored', async () => {
      const { svc, dataSource } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig: { ...existingOrgConfig, modelId: '' }, existingSecretRef });
      await expect(svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { provider: AssistProviderENUM.OLLAMA, baseUrl: 'http://localhost:11434' })).rejects.toThrow('modelId required');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it.each([{ modelId: '' }, { provider: AssistProviderENUM.OLLAMA, modelId: '', baseUrl: 'http://localhost:11434' }])('refuses an empty model also without a change of vendor, or for Ollama: %j (web-057-01)', async (body) => {
      const { svc, dataSource } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });
      await expect(svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], body)).rejects.toThrow('modelId required');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('refuses an empty model', async () => {
      const { svc, dataSource } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });
      await expect(svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { provider: AssistProviderENUM.OPENAI, modelId: '', apiKey: 'sk-1' })).rejects.toThrow('modelId required');
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });
  });

  describe('modelId validation via AssistModelRegistryService.assertKnown', () => {
    it('rejects an unknown modelId with a 400 before any write', async () => {
      const { svc, modelRegistry, dataSource, vault } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });
      modelRegistry.isKnown.mockReturnValue(false);

      await expect(
        svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
          mode: AssistModeENUM.ORG_KEY,
          provider: AssistProviderENUM.ANTHROPIC,
          modelId: 'made-up-model',
          apiKey: 'sk-ant-1',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(modelRegistry.isKnown).toHaveBeenCalledWith('made-up-model');
      // Rejected before any write — no vault write, no transaction.
      expect(vault.write).not.toHaveBeenCalled();
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    // Negative control for the test above: the SAME body shape with a KNOWN
    // modelId must NOT throw — proves the rejection is really about the
    // registry check and not some other field (provider, apiKey) in the body.
    it('accepts a known modelId (negative control for the rejection above)', async () => {
      const { svc, modelRegistry, dataSource } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });
      modelRegistry.isKnown.mockReturnValue(true);

      await expect(
        svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
          mode: AssistModeENUM.ORG_KEY,
          provider: AssistProviderENUM.ANTHROPIC,
          modelId: 'claude-opus-5-6',
          apiKey: 'sk-ant-1',
        }),
      ).resolves.toBeDefined();

      expect(modelRegistry.isKnown).toHaveBeenCalledWith('claude-opus-5-6');
      expect(dataSource.transaction).toHaveBeenCalled();
    });

    it('does not consult the registry at all when the body has no modelId (e.g. an apiKey-only rotation)', async () => {
      const existingOrgConfig = { organizationId: orgId, apiKeySecretRefId: 'ref-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' } as AssistOrgConfig;
      const existingSecretRef = { secretRefId: 'ref-1', vaultPath: 'assist/org/orig' };
      const { svc, modelRegistry } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });

      await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { apiKey: 'sk-ant-2' });

      expect(modelRegistry.isKnown).not.toHaveBeenCalled();
    });

    // F1: an ORG_KEY Ollama config whose model is uncatalogued must SAVE — the
    // pricing-catalog gate is skipped for OLLAMA. De-stubbed negative control:
    // isKnown() returns false (Ollama models are never catalogued), so before
    // the fix assertKnown fired and 400'd the save; after, it is skipped.
    it('F1: saves an ORG_KEY Ollama config even though its model is absent from the pricing catalog (assertKnown skipped for OLLAMA)', async () => {
      const { svc, modelRegistry, events, dataSource } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });
      modelRegistry.isKnown.mockReturnValue(false);

      await expect(
        svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
          mode: AssistModeENUM.ORG_KEY,
          provider: AssistProviderENUM.OLLAMA,
          modelId: 'gemma4:latest',
          baseUrl: 'http://localhost:11434',
        }),
      ).resolves.toBeDefined();

      expect(modelRegistry.assertKnown).not.toHaveBeenCalled();
      expect(dataSource.transaction).toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledWith('assist.org_config.updated', expect.objectContaining({ provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest' }));
    });
  });

  // ─── F2: write-time SSRF validation of an admin-supplied Ollama baseUrl
  // (parity with AssistUserConfigService.upsertMyConfig / SVC-SEC-095) ───────
  describe('baseUrl write-time SSRF validation (F2)', () => {
    it('rejects a private/blocked-host Ollama baseUrl in a DEPLOYED env BEFORE any vault write, secret create, or transaction', async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockRejectedValueOnce(new Error('baseUrl: host not allowed'));
      try {
        const { svc, vault, dataSource, secretRefCreateFn } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig: null, existingSecretRef: null });
        await expect(
          svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
            mode: AssistModeENUM.ORG_KEY,
            provider: AssistProviderENUM.OLLAMA,
            modelId: 'gemma4:latest',
            baseUrl: 'http://169.254.169.254',
          }),
        ).rejects.toThrow(/host not allowed/i);
        expect(assertPublicUrlAsync).toHaveBeenCalledWith('http://169.254.169.254', 'baseUrl');
        expect(vault.write).not.toHaveBeenCalled();
        expect(secretRefCreateFn).not.toHaveBeenCalled();
        expect(dataSource.transaction).not.toHaveBeenCalled();
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
        assertPublicUrlAsync.mockReset();
        assertPublicUrlAsync.mockResolvedValue(undefined);
      }
    });

    it('accepts a public Ollama baseUrl in a DEPLOYED env (validated, then persisted in the transaction)', async () => {
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockResolvedValue(undefined);
      try {
        const { svc, dataSource } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig: null, existingSecretRef: null });
        await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
          mode: AssistModeENUM.ORG_KEY,
          provider: AssistProviderENUM.OLLAMA,
          modelId: 'gemma4:latest',
          baseUrl: 'https://ollama.public.example.com',
        });
        expect(assertPublicUrlAsync).toHaveBeenCalledWith('https://ollama.public.example.com', 'baseUrl');
        expect(dataSource.transaction).toHaveBeenCalled();
      } finally {
        process.env.NODE_ENV = prevNodeEnv;
        assertPublicUrlAsync.mockReset();
        assertPublicUrlAsync.mockResolvedValue(undefined);
      }
    });

    it('dev-loopback Ollama baseUrl saves without the SSRF check (ASSIST-OLLAMA-LOCAL carve-out)', async () => {
      // NODE_ENV=test (non-deployed) → assertAssistBaseUrlAllowed skips assertPublicUrlAsync.
      assertPublicUrlAsync.mockReset();
      assertPublicUrlAsync.mockResolvedValue(undefined);
      const { svc, dataSource } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig: null, existingSecretRef: null });
      await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
        mode: AssistModeENUM.ORG_KEY,
        provider: AssistProviderENUM.OLLAMA,
        modelId: 'gemma4:latest',
        baseUrl: 'http://localhost:11434',
      });
      expect(assertPublicUrlAsync).not.toHaveBeenCalled();
      expect(dataSource.transaction).toHaveBeenCalled();
    });
  });

  it('rotation: Phase-aware update (secretRefService.update) — no new SecretRef row (W0.12)', async () => {
    const existingOrgConfig = { organizationId: orgId, apiKeySecretRefId: 'ref-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' } as AssistOrgConfig;
    const existingSecretRef = { secretRefId: 'ref-1', vaultPath: 'assist/org/orig' };
    const { svc, vault, secretRefUpdateFn, secretRefRepoRead, emSave } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef });
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { apiKey: 'sk-ant-2' });
    // W0.12: vault.write is NO LONGER called directly — secretRefService.update() handles it Phase-aware.
    expect(vault.write).not.toHaveBeenCalled();
    expect(secretRefUpdateFn).toHaveBeenCalledWith(orgId, 'ref-1', { value: 'sk-ant-2' }, actorUserId);
    // Read replica was queried for the existing SecretRef (rotation path).
    expect(secretRefRepoRead.findOne).toHaveBeenCalled();
    // No new SecretRef row — only the OrgConfig is saved inside the transaction.
    // No mode change — so no Organization save either.
    expect(emSave).toHaveBeenCalledTimes(1); // AssistOrgConfig only
  });

  it('Fix 2: existing.apiKeySecretRefId set but SecretRef row missing (replica lag) — creates new SecretRef via secretRefService.create (W0.12)', async () => {
    // OrgConfig says apiKeySecretRefId='ref-stale' but the SecretRef row is not
    // found on the read replica. secretRefService.create() inserts the new row
    // outside the transaction; secretRefIsNew=false so the tx saves only OrgConfig.
    const existingOrgConfig = { organizationId: orgId, apiKeySecretRefId: 'ref-stale', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6' } as AssistOrgConfig;
    // SecretRef row is missing (null) — simulates replica lag.
    const { svc, vault, secretRefCreateFn, emSave } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig, existingSecretRef: null });
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { apiKey: 'sk-ant-new' });
    // W0.12: vault.write is NO LONGER called directly.
    expect(vault.write).not.toHaveBeenCalled();
    expect(secretRefCreateFn).toHaveBeenCalled();
    // secretRefService.create() inserts the SecretRef OUTSIDE the tx.
    // The transaction only saves AssistOrgConfig update = 1 em.save call (no mode change).
    expect(emSave).toHaveBeenCalledTimes(1);
  });

  it('Fix 7: non-ORG_KEY mode change (PLATFORM_KEY → DISABLED) saves org via organizationRepo, not transaction', async () => {
    // For non-ORG_KEY targets there is no dataSource.transaction block — the
    // org mode save must still happen via organizationRepo.update (standalone).
    const { svc, organizationRepo, dataSource } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });
    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { mode: AssistModeENUM.DISABLED });
    expect(organizationRepo.update).toHaveBeenCalledWith({ organizationId: orgId }, { assistMode: AssistModeENUM.DISABLED });
    // No ORG_KEY tx for this path.
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('svc-03-F2: ORG_KEY first-time creation does NOT re-read from read replica for autonomy patch', async () => {
    // When ORG_KEY creates a brand-new AssistOrgConfig row inside the transaction,
    // the autonomy patch (if any) must use the just-saved `orgConfig` value rather
    // than issuing a second orgRepoRead.findOne() — that second read would race
    // replica lag and could return null for the newly-committed row.
    const { svc, orgRepoRead } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });

    // Inject a stub orgConfigRepo.update so the autonomy patch doesn't throw when
    // it tries to call update() on the null-initialized orgConfigRepo.
    (svc as unknown as { orgConfigRepo: { update: jest.Mock } }).orgConfigRepo = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };

    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
      mode: AssistModeENUM.ORG_KEY,
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKey: 'sk-ant-1',
      autonomyMaxSelfDrivenRuns: 5,
    });

    // orgRepoRead.findOne should be called only ONCE — for the pre-write "does an
    // AssistOrgConfig row already exist?" read (before the transaction). It must
    // NOT be called a second time for the autonomy-patch row-lookup (svc-03-F2).
    expect(orgRepoRead.findOne).toHaveBeenCalledTimes(1);
  });

  // ─── SVC-SEC-094 — disallowUserByoKey is mode-independent ─────────────────

  describe('disallowUserByoKey', () => {
    it('persists a standalone flip on a PLATFORM_KEY org (no mode change, no ORG_KEY transaction) and audits it', async () => {
      // The regression this guards: the org row was only ever saved when
      // `modeChanged`, so a policy-only PATCH would have been silently dropped
      // for every org not on ORG_KEY.
      const { svc, organizationRepo, events, dataSource } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null });

      await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { disallowUserByoKey: true });

      expect(organizationRepo.update).toHaveBeenCalledWith({ organizationId: orgId }, { assistDisallowUserByoKey: true });
      expect(dataSource.transaction).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledWith('assist.byo_policy.changed', expect.objectContaining({ organizationId: orgId, from: false, to: true, actorUserId }));
    });

    it('persists inside the ORG_KEY transaction when the same PATCH also configures an org key', async () => {
      const { svc, emUpdate, events } = buildSvc({ currentMode: AssistModeENUM.ORG_KEY, existingOrgConfig: null, existingSecretRef: null });

      await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
        provider: AssistProviderENUM.ANTHROPIC,
        modelId: 'claude-opus-5-6',
        apiKey: 'sk-ant-1',
        disallowUserByoKey: true,
      });

      // The org row rides the same transaction as the config write, so a
      // rollback reverts the policy along with everything else.
      expect(emUpdate).toHaveBeenCalledWith(Organization, { organizationId: orgId }, { assistDisallowUserByoKey: true });
      expect(events.emit).toHaveBeenCalledWith('assist.byo_policy.changed', expect.objectContaining({ from: false, to: true }));
    });

    it('turning it OFF is audited too — it re-enables every user personal key in the org', async () => {
      const { svc, events } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null, currentDisallowUserByoKey: true });

      await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { disallowUserByoKey: false });

      expect(events.emit).toHaveBeenCalledWith('assist.byo_policy.changed', expect.objectContaining({ from: true, to: false }));
    });

    it('a no-op PATCH (same value) neither saves nor emits', async () => {
      const { svc, organizationRepo, events } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null, currentDisallowUserByoKey: true });

      await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], { disallowUserByoKey: true });

      expect(organizationRepo.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalledWith('assist.byo_policy.changed', expect.anything());
    });

    it('an omitted field leaves the policy alone (undefined ≠ false)', async () => {
      const { svc, organizationRepo, events } = buildSvc({ currentMode: AssistModeENUM.PLATFORM_KEY, existingOrgConfig: null, existingSecretRef: null, currentDisallowUserByoKey: true });

      await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {});

      expect(organizationRepo.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalledWith('assist.byo_policy.changed', expect.anything());
    });
  });
});

describe('AssistConfigService.updateOrgConfig — autonomy overrides (B1)', () => {
  const orgId = 'org-b1';
  const actorUserId = 'user-b1';

  // Builds a service instance wired up for autonomy-cap tests.
  // existingOrgConfig is what orgRepoRead returns for the pre-write read.
  // orgConfigRepo.update is the write path for the autonomy patch.
  function buildSvc({ existingOrgConfig }: { existingOrgConfig: AssistOrgConfig | null }) {
    const organizationRepo: { findOne: jest.Mock; update: jest.Mock } = {
      findOne: jest.fn().mockResolvedValue({ organizationId: orgId, assistMode: AssistModeENUM.ORG_KEY }),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const orgRepoRead: { findOne: jest.Mock } = {
      findOne: jest.fn().mockResolvedValue(existingOrgConfig),
    };
    const secretRefRepoRead: { findOne: jest.Mock } = {
      findOne: jest.fn().mockResolvedValue(null),
    };
    const orgConfigRepo: { update: jest.Mock } = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    const events: { emit: jest.Mock } = { emit: jest.fn() };
    const vault: { write: jest.Mock } = { write: jest.fn().mockResolvedValue(undefined) };
    const emSave = jest.fn().mockImplementation((_Entity: unknown, entity: { secretRefId?: string }) => Promise.resolve({ ...entity, secretRefId: entity.secretRefId ?? 'new-ref' }));
    const emUpdate = jest.fn().mockResolvedValue({ affected: 1 });
    const dataSource = {
      transaction: jest.fn().mockImplementation((fn: (em: { findOne: jest.Mock; save: jest.Mock; update: jest.Mock }) => Promise<unknown>) => fn({ findOne: jest.fn().mockResolvedValue(existingOrgConfig), save: emSave, update: emUpdate })),
    };
    const svc = new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistPlatformConfig>,
      orgConfigRepo as unknown as Repository<AssistOrgConfig>,
      orgRepoRead as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<Organization>,
      events as unknown as KFEventEmitterV2,
      vault as unknown as VaultClient,
      secretRefRepoRead as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      dataSource as unknown as import('typeorm').DataSource,
      null as unknown as SecretRefService,
      // Not exercising modelId validation in this describe block — every
      // modelId is "known" so the autonomy-override behavior under test is
      // unaffected.
      { isKnown: () => true, assertKnown: () => undefined } as unknown as AssistModelRegistryService,
    );
    (svc as unknown as { organizationRepo: unknown }).organizationRepo = organizationRepo;
    return { svc, orgConfigRepo, orgRepoRead, events };
  }

  it('persists both autonomy fields when org-config row exists', async () => {
    const existingOrgConfig = {
      organizationId: orgId,
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKeySecretRefId: 'ref-1',
      autonomyMaxSelfDrivenRuns: null,
      autonomyMaxLoopWallClockMs: null,
    } as AssistOrgConfig;
    const { svc, orgConfigRepo } = buildSvc({ existingOrgConfig });

    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
      autonomyMaxSelfDrivenRuns: 5,
      autonomyMaxLoopWallClockMs: 180000,
    });

    expect(orgConfigRepo.update).toHaveBeenCalledWith(
      { organizationId: orgId },
      expect.objectContaining({
        autonomyMaxSelfDrivenRuns: 5,
        autonomyMaxLoopWallClockMs: 180000,
      }),
    );
  });

  it('persists null to clear autonomy fields back to platform defaults', async () => {
    const existingOrgConfig = {
      organizationId: orgId,
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKeySecretRefId: 'ref-1',
      autonomyMaxSelfDrivenRuns: 5,
      autonomyMaxLoopWallClockMs: 180000,
    } as AssistOrgConfig;
    const { svc, orgConfigRepo } = buildSvc({ existingOrgConfig });

    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
      autonomyMaxSelfDrivenRuns: null,
      autonomyMaxLoopWallClockMs: null,
    });

    expect(orgConfigRepo.update).toHaveBeenCalledWith(
      { organizationId: orgId },
      expect.objectContaining({
        autonomyMaxSelfDrivenRuns: null,
        autonomyMaxLoopWallClockMs: null,
      }),
    );
  });

  it('does NOT call orgConfigRepo.update when neither autonomy field is present in body', async () => {
    const existingOrgConfig = {
      organizationId: orgId,
      provider: AssistProviderENUM.ANTHROPIC,
      modelId: 'claude-opus-5-6',
      apiKeySecretRefId: 'ref-1',
    } as AssistOrgConfig;
    const { svc, orgConfigRepo } = buildSvc({ existingOrgConfig });

    await svc.updateOrgConfig(orgId, actorUserId, [PermissionENUM.ASSIST_ORG_CONFIGURE], {
      modelId: 'claude-sonnet-5-6',
    });

    expect(orgConfigRepo.update).not.toHaveBeenCalled();
  });
});

describe('AssistConfigService.resolveForOrg — Ollama', () => {
  const orgId = '00000000-0000-0000-0000-000000000001';

  function buildOllama(mode: AssistModeENUM, path: 'platform' | 'org') {
    const ollamaPlatform = path === 'platform' ? { apiKeyVaultPath: null, provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', baseUrl: 'http://localhost:11434' } : null;
    const ollamaOrg = path === 'org' ? { apiKeySecretRefId: null, provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', baseUrl: 'http://localhost:11434' } : null;
    const orgRepoRead = { findOne: jest.fn().mockResolvedValue({ assistMode: mode }) } as unknown as Repository<Organization>;
    const platformRepoRead = { findOne: jest.fn().mockResolvedValue(ollamaPlatform) } as unknown as Repository<AssistPlatformConfig>;
    const orgConfigRepoRead = { findOne: jest.fn().mockResolvedValue(ollamaOrg) } as unknown as Repository<AssistOrgConfig>;
    const vault: { read: jest.Mock } = { read: jest.fn() };
    const svc = new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      platformRepoRead,
      null as unknown as Repository<AssistOrgConfig>,
      orgConfigRepoRead,
      orgRepoRead,
      null as unknown as KFEventEmitterV2,
      vault as unknown as VaultClient,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      null as unknown as DataSource,
      null as unknown as SecretRefService,
      null as unknown as AssistModelRegistryService,
    );
    (svc as unknown as { secretRefRepoRead: unknown }).secretRefRepoRead = { findOne: jest.fn() };
    return { svc, vault };
  }

  beforeEach(() => {
    assertPublicUrlAsync.mockReset();
    assertPublicUrlAsync.mockResolvedValue(undefined); // default: public host
  });

  it('PLATFORM_KEY + Ollama returns OK without reading vault', async () => {
    const { svc, vault } = buildOllama(AssistModeENUM.PLATFORM_KEY, 'platform');
    const result = await svc.resolveForOrg(orgId);
    expect(result).toEqual({
      status: 'OK',
      provider: AssistProviderENUM.OLLAMA,
      modelId: 'gemma4:latest',
      apiKey: 'ollama',
      baseUrl: 'http://localhost:11434',
      source: 'platform',
    });
    expect(vault.read).not.toHaveBeenCalled();
  });

  it('PLATFORM_KEY + Ollama rejects a private-IP baseUrl via assertPublicUrlAsync in a DEPLOYED env (SSRF, P0.4)', async () => {
    // ASSIST-OLLAMA-LOCAL: the baseUrl SSRF gate is dev-carved-out, so the strict
    // rejection only fires in production/staging. Force a deployed env for this test.
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assertPublicUrlAsync.mockRejectedValueOnce(new Error('baseUrl: host not allowed'));
      const orgRepoRead = { findOne: jest.fn().mockResolvedValue({ assistMode: AssistModeENUM.PLATFORM_KEY }) } as unknown as Repository<Organization>;
      const platformRepoRead = { findOne: jest.fn().mockResolvedValue({ apiKeyVaultPath: null, provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', baseUrl: 'http://169.254.169.254' }) } as unknown as Repository<AssistPlatformConfig>;
      const svc = new AssistConfigService(
        null as unknown as Repository<AssistPlatformConfig>,
        platformRepoRead,
        null as unknown as Repository<AssistOrgConfig>,
        null as unknown as Repository<AssistOrgConfig>,
        orgRepoRead,
        null as unknown as KFEventEmitterV2,
        null as unknown as VaultClient,
        null as unknown as Repository<SecretRef>,
        null as unknown as Repository<SecretRef>,
        null as unknown as Repository<Organization>,
        null as unknown as DataSource,
        null as unknown as SecretRefService,
        null as unknown as AssistModelRegistryService,
      );
      await expect(svc.resolveForOrg(orgId)).rejects.toThrow(/host not allowed/i);
      expect(assertPublicUrlAsync).toHaveBeenCalledWith('http://169.254.169.254', 'baseUrl');
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('PLATFORM_KEY + Ollama ALLOWS a localhost baseUrl in dev (assertPublicUrlAsync skipped — ASSIST-OLLAMA-LOCAL)', async () => {
    // NODE_ENV=test (non-deployed): the dev carve-out skips the public-URL SSRF
    // gate so a locally-running Ollama at localhost is reachable.
    const orgRepoRead = { findOne: jest.fn().mockResolvedValue({ assistMode: AssistModeENUM.PLATFORM_KEY }) } as unknown as Repository<Organization>;
    const platformRepoRead = { findOne: jest.fn().mockResolvedValue({ apiKeyVaultPath: null, provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', baseUrl: 'http://localhost:11434' }) } as unknown as Repository<AssistPlatformConfig>;
    const svc = new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      platformRepoRead,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      orgRepoRead,
      null as unknown as KFEventEmitterV2,
      null as unknown as VaultClient,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      null as unknown as DataSource,
      null as unknown as SecretRefService,
      null as unknown as AssistModelRegistryService,
    );
    const result = await svc.resolveForOrg(orgId);
    expect(result).toMatchObject({ status: 'OK', baseUrl: 'http://localhost:11434' });
    expect(assertPublicUrlAsync).not.toHaveBeenCalled();
  });

  it('PLATFORM_KEY + Ollama with null baseUrl defaults to http://localhost:11434', async () => {
    const orgRepoRead = { findOne: jest.fn().mockResolvedValue({ assistMode: AssistModeENUM.PLATFORM_KEY }) } as unknown as Repository<Organization>;
    const platformRepoRead = { findOne: jest.fn().mockResolvedValue({ apiKeyVaultPath: null, provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', baseUrl: null }) } as unknown as Repository<AssistPlatformConfig>;
    const svc = new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      platformRepoRead,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      orgRepoRead,
      null as unknown as KFEventEmitterV2,
      null as unknown as VaultClient,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      null as unknown as DataSource,
      null as unknown as SecretRefService,
      null as unknown as AssistModelRegistryService,
    );
    const result = await svc.resolveForOrg(orgId);
    expect(result).toMatchObject({ status: 'OK', baseUrl: 'http://localhost:11434' });
  });

  it('ORG_KEY + Ollama returns OK without reading vault', async () => {
    const { svc, vault } = buildOllama(AssistModeENUM.ORG_KEY, 'org');
    const result = await svc.resolveForOrg(orgId);
    expect(result).toEqual({
      status: 'OK',
      provider: AssistProviderENUM.OLLAMA,
      modelId: 'gemma4:latest',
      apiKey: 'ollama',
      baseUrl: 'http://localhost:11434',
      source: 'org',
    });
    expect(vault.read).not.toHaveBeenCalled();
  });

  it('ORG_KEY + Ollama with stale apiKeySecretRefId still returns OK without vault', async () => {
    const orgRepoRead = { findOne: jest.fn().mockResolvedValue({ assistMode: AssistModeENUM.ORG_KEY }) } as unknown as Repository<Organization>;
    const orgConfigRepoRead = { findOne: jest.fn().mockResolvedValue({ apiKeySecretRefId: 'stale-ref', provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', baseUrl: null }) } as unknown as Repository<AssistOrgConfig>;
    const vault: { read: jest.Mock } = { read: jest.fn() };
    const svc = new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      orgConfigRepoRead,
      orgRepoRead,
      null as unknown as KFEventEmitterV2,
      vault as unknown as VaultClient,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      null as unknown as DataSource,
      null as unknown as SecretRefService,
      null as unknown as AssistModelRegistryService,
    );
    const result = await svc.resolveForOrg('00000000-0000-0000-0000-000000000001');
    expect(result).toMatchObject({ status: 'OK', provider: AssistProviderENUM.OLLAMA, apiKey: 'ollama' });
    expect(vault.read).not.toHaveBeenCalled();
  });
});

describe('AssistConfigService.updatePlatformConfig — Ollama skips vault', () => {
  const actorUserId = 'user-1';
  const actorPerms = [PermissionENUM.ASSIST_PLATFORM_CONFIGURE];

  it('saves Ollama config without writing to vault, and does NOT run the pricing-catalog check (F1: assertKnown skipped for OLLAMA)', async () => {
    const platformRepo: { findOne: jest.Mock; save: jest.Mock } = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn().mockImplementation((e: unknown) => Promise.resolve(e)),
    };
    const platformRepoRead: { findOne: jest.Mock } = {
      findOne: jest.fn().mockResolvedValue(null),
    };
    const vault: { write: jest.Mock } = { write: jest.fn() };
    const events: { emit: jest.Mock } = { emit: jest.fn() };
    // De-stubbed (F1): a REAL registry where an Ollama model id is NOT in the
    // pricing catalog (isKnown() === false) and assertKnown() mirrors the real
    // throw. The prior stub `{ isKnown: () => true, assertKnown: () => undefined }`
    // MASKED the regression — updatePlatformConfig gated assertKnown only on
    // modelId presence, so it fired for OLLAMA (whose local models are never
    // catalogued) and 400'd every Ollama platform save. This test now fails
    // before the fix and passes after.
    const modelRegistry: { isKnown: jest.Mock; assertKnown: jest.Mock } = {
      isKnown: jest.fn().mockReturnValue(false),
      assertKnown: jest.fn(),
    };
    modelRegistry.assertKnown.mockImplementation((_provider: AssistProviderENUM, modelId: string) => {
      if (!(modelRegistry.isKnown(modelId) as boolean)) {
        throw new BadRequestException(`Unknown Assist modelId '${modelId}' — not present in the pricing catalog`);
      }
    });
    const svc = new AssistConfigService(
      platformRepo as unknown as Repository<AssistPlatformConfig>,
      platformRepoRead as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<Organization>,
      events as unknown as KFEventEmitterV2,
      vault as unknown as VaultClient,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      { transaction: (fn: (em: unknown) => Promise<unknown>) => fn({ findOne: () => Promise.resolve(null), save: (_e: unknown, v: unknown) => platformRepo.save(v) as Promise<unknown> }) } as unknown as DataSource,
      null as unknown as SecretRefService,
      modelRegistry as unknown as AssistModelRegistryService,
    );
    await svc.updatePlatformConfig(actorUserId, actorPerms, {
      provider: AssistProviderENUM.OLLAMA,
      modelId: 'gemma4:latest',
      baseUrl: 'http://localhost:11434',
    });
    expect(vault.write).not.toHaveBeenCalled();
    // OLLAMA is exempt from the pricing-catalog gate (local models cost $0 and
    // are legitimately absent from the catalog).
    expect(modelRegistry.assertKnown).not.toHaveBeenCalled();
    expect(platformRepo.save).toHaveBeenCalledWith(expect.objectContaining({ provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', baseUrl: 'http://localhost:11434' }));
  });
});

describe('AssistConfigService.listOllamaModels — SSRF validation (DNS-resolving, every env — sec G6)', () => {
  // listOllamaModels now uses fetchPinned (XC-injection-sandbox-F7 / svc-03-F1):
  // single DNS resolution + IP pinning to close the TOCTOU window between validation
  // and connect. fetchPinnedMock controls the behavior for each test.

  beforeEach(() => {
    jest.clearAllMocks();
    // Default: successful fetch with empty models list
    fetchPinnedMock.mockImplementation(async (_url, _init, consume) => {
      const fakeResp = new Response(JSON.stringify({ models: [] }), { status: 200 });
      return consume(fakeResp);
    });
  });

  function buildSvc(): AssistConfigServiceType {
    return new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      null as unknown as Repository<Organization>,
      null as unknown as KFEventEmitterV2,
      null as unknown as VaultClient,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      null as unknown as DataSource,
      null as unknown as SecretRefService,
      null as unknown as AssistModelRegistryService,
    );
  }

  it('returns { models: [] } when fetchPinned rejects with SsrfPolicyError (private host)', async () => {
    // XC-injection-sandbox-F7: fetchPinned rejects on SSRF-blocked host — must
    // return { models: [] } without surfacing a 500 to the admin UI.
    fetchPinnedMock.mockRejectedValueOnce(new MockSsrfPolicyError('baseUrl: host not allowed'));
    const svc = buildSvc();
    const result = await svc.listOllamaModels('http://169.254.169.254:11434');
    expect(result).toEqual({ models: [] });
    expect(fetchPinnedMock).toHaveBeenCalledTimes(1);
  });

  // RES-SVC-9. The degrade stays; the SILENCE goes. A bare `catch {}` made an
  // SSRF block, a DNS failure, a timeout and a garbage response all render as
  // "this Ollama has no models installed", with nothing anywhere saying why.
  it('WARNS when the probe fails instead of degrading silently, naming the host but not the path', async () => {
    const svc = buildSvc();
    const warn = jest.spyOn((svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);
    fetchPinnedMock.mockRejectedValueOnce(new MockSsrfPolicyError('baseUrl: host not allowed'));

    const result = await svc.listOllamaModels('http://ollama.example.com:11434/some/path?token=shh');

    expect(result).toEqual({ models: [] });
    expect(warn).toHaveBeenCalledTimes(1);
    const line = warn.mock.calls[0][0];
    expect(line).toContain('ollama.example.com:11434');
    expect(line).toContain('host not allowed');
    // The admin-supplied URL's path/query never reaches the log line.
    expect(line).not.toContain('/some/path');
    expect(line).not.toContain('shh');
  });

  it('bounds the probe with a 5s signal — far tighter than fetchPinned own 30s default', async () => {
    const svc = buildSvc();
    fetchPinnedMock.mockRejectedValueOnce(new MockSsrfPolicyError('host not allowed'));
    jest.spyOn((svc as unknown as { logger: { warn: (m: string) => void } }).logger, 'warn').mockImplementation(() => undefined);

    await svc.listOllamaModels('http://10.0.0.1:11434');

    const init = fetchPinnedMock.mock.calls[0][1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
    expect(OLLAMA_PROBE_TIMEOUT_MS).toBe(5_000);
  });

  it('calls fetchPinned with the joined /api/tags URL (not the raw baseUrl)', async () => {
    // Verify the exact URL that will be fetched is validated — not a separate baseUrl
    // string (XC-injection-sandbox-F7 TOCTOU fix).
    fetchPinnedMock.mockRejectedValueOnce(new MockSsrfPolicyError('host not allowed'));
    const svc = buildSvc();
    await svc.listOllamaModels('http://10.0.0.1:11434');
    expect(fetchPinnedMock).toHaveBeenCalledWith('http://10.0.0.1:11434/api/tags', expect.objectContaining({ redirect: 'manual' }), expect.any(Function), expect.objectContaining({ field: 'baseUrl' }));
  });

  it('opts into allowPrivateTargets so a local Ollama (loopback/LAN) is reachable in dev (ASSIST-OLLAMA-LOCAL)', async () => {
    // The carve-out is inert in production/staging (enforced inside fetchPinned); here
    // we only assert listOllamaModels REQUESTS it, so local dev can probe localhost.
    const svc = buildSvc();
    await svc.listOllamaModels('http://localhost:11434');
    expect(fetchPinnedMock).toHaveBeenCalledWith('http://localhost:11434/api/tags', expect.objectContaining({ redirect: 'manual' }), expect.any(Function), expect.objectContaining({ field: 'baseUrl', allowPrivateTargets: true }));
  });

  it('fetches from Ollama when fetchPinned resolves (public host)', async () => {
    fetchPinnedMock.mockImplementationOnce(async (_url, _init, consume) => {
      const resp = new Response(JSON.stringify({ models: [{ name: 'gemma4:latest' }] }), { status: 200 });
      return consume(resp);
    });
    const svc = buildSvc();
    const result = await svc.listOllamaModels('https://ollama.example.com');
    expect(result).toEqual({ models: ['gemma4:latest'] });
    expect(fetchPinnedMock).toHaveBeenCalledTimes(1);
  });

  it('asks for a limited answer, and takes only names from it', async () => {
    const names = Array.from({ length: 1_500 }, (_, i) => ({ name: `m${i}` }));
    for (const [answer, models] of [
      [{ models: [{ name: 'a' }, null, { name: 5 }, { name: 'x'.repeat(300) }, 'b', { name: { toString: 'c' } }] }, ['a']],
      [{ models: { length: 1e9 } }, []],
      [null, []],
      [{ models: names }, names.slice(0, 1_000).map(({ name }) => name)],
    ]) {
      fetchPinnedMock.mockImplementationOnce(async (_url, _init, consume) => consume(new Response(JSON.stringify(answer), { status: 200 })));
      expect(await buildSvc().listOllamaModels('https://ollama.example.com')).toEqual({ models });
    }
    expect(fetchPinnedMock).toHaveBeenCalledWith(expect.any(String), expect.any(Object), expect.any(Function), expect.objectContaining({ maxResponseBytes: 1024 * 1024 }));
  });

  // AS1 Step 3: empty/blank baseUrl must return silently without fetchPinned call.
  it('returns { models: [] } immediately when baseUrl is empty string (no guard, no fetch)', async () => {
    const svc = buildSvc();
    const result = await svc.listOllamaModels('');
    expect(result).toEqual({ models: [] });
    expect(fetchPinnedMock).not.toHaveBeenCalled();
  });

  it('returns { models: [] } immediately when baseUrl is whitespace only', async () => {
    const svc = buildSvc();
    const result = await svc.listOllamaModels('   ');
    expect(result).toEqual({ models: [] });
    expect(fetchPinnedMock).not.toHaveBeenCalled();
  });
});

// ── F4: hasApiKey must reflect the effective provider, not a stale key pointer ──
describe('AssistConfigService.getOrgConfigView', () => {
  const orgId = 'org-1';

  function build({ org, cfg }: { org?: Partial<Organization>; cfg: Partial<AssistOrgConfig> | null }) {
    const organizationRepoRead = {
      findOne: jest.fn().mockResolvedValue({ organizationId: orgId, assistMode: AssistModeENUM.ORG_KEY, assistDisallowUserByoKey: false, ...org }),
    } as unknown as Repository<Organization>;
    const orgRepoRead = { findOne: jest.fn().mockResolvedValue(cfg) } as unknown as Repository<AssistOrgConfig>;
    return new AssistConfigService(
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistPlatformConfig>,
      null as unknown as Repository<AssistOrgConfig>,
      orgRepoRead,
      organizationRepoRead,
      null as unknown as KFEventEmitterV2,
      null as unknown as VaultClient,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<SecretRef>,
      null as unknown as Repository<Organization>,
      null as unknown as DataSource,
      null as unknown as SecretRefService,
      null as unknown as AssistModelRegistryService,
    );
  }

  it('F4: an OLLAMA org config reports hasApiKey:false even with a stale apiKeySecretRefId', async () => {
    const svc = build({ cfg: { provider: AssistProviderENUM.OLLAMA, modelId: 'gemma4:latest', apiKeySecretRefId: 'ref-stale', baseUrl: 'http://localhost:11434' } });
    const view = await svc.getOrgConfigView(orgId);
    expect(view.hasApiKey).toBe(false);
  });

  // Negative control: a keyed non-OLLAMA config still reports hasApiKey:true.
  it('a non-OLLAMA org config with a key still reports hasApiKey:true', async () => {
    const svc = build({ cfg: { provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-5-6', apiKeySecretRefId: 'ref-1' } });
    const view = await svc.getOrgConfigView(orgId);
    expect(view.hasApiKey).toBe(true);
  });
});
