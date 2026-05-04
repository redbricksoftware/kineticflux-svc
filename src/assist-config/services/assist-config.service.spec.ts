import { ForbiddenException } from '@nestjs/common';
import { AssistModeENUM, AssistProviderENUM, PermissionENUM } from '@kineticflux/shared-dto';
import { AssistConfigService } from './assist-config.service';

describe('AssistConfigService.validateModeTransition', () => {
  let svc: AssistConfigService;
  beforeEach(() => {
    // Construct with nulls for deps we don't exercise here. The dispatch table
    // for transitions is pure — no repos, vault, or events touched.
    svc = new AssistConfigService(
      null as never, null as never, null as never, null as never,
      null as never, null as never, null as never,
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
    mode, platform, org,
    vaultRead = jest.fn().mockResolvedValue('plaintext-key'),
    secretRefById = jest.fn().mockResolvedValue({ vaultPath: 'secret/data/foo' }),
  }: {
    mode: AssistModeENUM,
    platform: { apiKeyVaultPath: string | null, provider: AssistProviderENUM, modelId: string } | null,
    org: { apiKeySecretRefId: string | null, provider: AssistProviderENUM, modelId: string } | null,
    vaultRead?: jest.Mock,
    secretRefById?: jest.Mock,
  }) {
    const orgRepoRead = { findOne: jest.fn().mockResolvedValue({ assistMode: mode }) } as never;
    const platformRepoRead = { findOne: jest.fn().mockResolvedValue(platform) } as never;
    const orgConfigRepoRead = { findOne: jest.fn().mockResolvedValue(org) } as never;
    const secretRepoRead = { findOne: secretRefById } as never;
    const vault = { read: vaultRead } as never;
    const svc = new AssistConfigService(
      null as never, platformRepoRead,
      null as never, orgConfigRepoRead,
      orgRepoRead, null as never, vault,
    );
    (svc as never as { secretRefRepoRead: unknown }).secretRefRepoRead = secretRepoRead;
    return svc;
  }

  it('returns DISABLED', async () => {
    const svc = build({ mode: AssistModeENUM.DISABLED, platform: null, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'DISABLED' });
  });

  it('returns NOT_CONFIGURED when PLATFORM_KEY but platform row missing', async () => {
    const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: null, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' });
  });

  it('returns NOT_CONFIGURED when PLATFORM_KEY but apiKeyVaultPath null', async () => {
    const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: { apiKeyVaultPath: null, provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7' }, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'platform_key_not_set' });
  });

  it('returns OK when PLATFORM_KEY and key set', async () => {
    const svc = build({ mode: AssistModeENUM.PLATFORM_KEY, platform: { apiKeyVaultPath: 'secret/data/platform', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7' }, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7', apiKey: 'plaintext-key' });
  });

  it('returns NOT_CONFIGURED when ORG_KEY but org row missing', async () => {
    const svc = build({ mode: AssistModeENUM.ORG_KEY, platform: null, org: null });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'NOT_CONFIGURED', reason: 'org_key_not_set' });
  });

  it('returns OK when ORG_KEY and key set', async () => {
    const svc = build({
      mode: AssistModeENUM.ORG_KEY, platform: null,
      org: { apiKeySecretRefId: 'sec-1', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7' },
    });
    await expect(svc.resolveForOrg(orgId)).resolves.toEqual({ status: 'OK', provider: AssistProviderENUM.ANTHROPIC, modelId: 'claude-opus-4-7', apiKey: 'plaintext-key' });
  });
});
