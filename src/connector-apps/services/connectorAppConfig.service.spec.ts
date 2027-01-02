import { Logger } from '@nestjs/common';
import { ConnectorOauthApp } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { getConnectorAppRecord, setConnectorAppSnapshot } from '../connectorAppConfig.store.js';
import type { SecretStore } from '../../secretRefs/services/secretStore.js';
import { ConnectorAppConfigService } from './connectorAppConfig.service.js';

type MockReadRepo = jest.Mocked<Pick<Repository<ConnectorOauthApp>, 'find'>>;
type MockVault = jest.Mocked<Pick<SecretStore, 'read'>>;

/** Minimal row shaped like the entity — only the fields `reload()` reads matter. */
function buildRow(vendor: string, overrides: Partial<ConnectorOauthApp> = {}, updatedDate?: Date): ConnectorOauthApp {
  return {
    connectorOauthAppId: `app-${vendor}`,
    vendor,
    credentialsVaultPath: null,
    redirectUri: null,
    config: null,
    enabled: true,
    updatedByUserId: null,
    ...overrides,
    standardFields: { updatedDate },
  } as ConnectorOauthApp;
}

describe('ConnectorAppConfigService', () => {
  let svc: ConnectorAppConfigService;
  let readRepo: MockReadRepo;
  let vault: MockVault;
  let warn: jest.SpiedFunction<typeof Logger.prototype.warn>;

  beforeEach(() => {
    readRepo = { find: jest.fn() };
    vault = { read: jest.fn() };
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    svc = new ConnectorAppConfigService(readRepo as unknown as Repository<ConnectorOauthApp>, vault as unknown as SecretStore);
  });

  afterEach(() => {
    warn.mockRestore();
    setConnectorAppSnapshot(new Map());
  });

  it('publishes a snapshot merging row fields with the Vault credential blob', async () => {
    (readRepo.find as jest.Mock).mockResolvedValue([buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk', redirectUri: 'http://cb', config: { subdomainOverride: 'acme' } })]);
    (vault.read as jest.Mock).mockResolvedValue(JSON.stringify({ clientId: 'cid', clientSecret: 'cs', signingSecret: 'sig' }));

    await svc.reload();

    expect(getConnectorAppRecord('zendesk')).toEqual({
      vendor: 'zendesk',
      enabled: true,
      redirectUri: 'http://cb',
      config: { subdomainOverride: 'acme' },
      clientId: 'cid',
      clientSecret: 'cs',
      signingSecret: 'sig',
    });
    // Platform-scope read (organizationId null) attributed to this service.
    expect(vault.read).toHaveBeenCalledWith('connector-apps/zendesk', expect.objectContaining({ organizationId: null, actorId: 'connector-app-config' }));
  });

  it('publishes row-only records for a row with no credentialsVaultPath, without touching Vault', async () => {
    (readRepo.find as jest.Mock).mockResolvedValue([buildRow('monday', { redirectUri: 'http://m/cb', enabled: false })]);

    await svc.reload();

    expect(vault.read).not.toHaveBeenCalled();
    expect(getConnectorAppRecord('monday')).toEqual({ vendor: 'monday', enabled: false, redirectUri: 'http://m/cb' });
  });

  it('degrades on a Vault read failure — keeps the previous secrets, warns, and does not throw', async () => {
    const first = buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk', redirectUri: 'http://old' }, new Date(1_000));
    (readRepo.find as jest.Mock).mockResolvedValue([first]);
    (vault.read as jest.Mock).mockResolvedValue(JSON.stringify({ clientId: 'cid', clientSecret: 'cs' }));
    await svc.reload();

    // Bump updatedDate so the re-read gate does NOT short-circuit — this must
    // exercise the failure path, not the cached-secret path.
    const second = buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk', redirectUri: 'http://new' }, new Date(2_000));
    (readRepo.find as jest.Mock).mockResolvedValue([second]);
    (vault.read as jest.Mock).mockRejectedValue(new Error('vault down'));

    await expect(svc.reload()).resolves.toBeUndefined();

    expect(getConnectorAppRecord('zendesk')).toEqual({ vendor: 'zendesk', enabled: true, redirectUri: 'http://new', clientId: 'cid', clientSecret: 'cs' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('zendesk'));
  });

  it('degrades the same way on a malformed Vault blob', async () => {
    const first = buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk' }, new Date(1_000));
    (readRepo.find as jest.Mock).mockResolvedValue([first]);
    (vault.read as jest.Mock).mockResolvedValue(JSON.stringify({ clientId: 'cid' }));
    await svc.reload();

    const second = buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk' }, new Date(2_000));
    (readRepo.find as jest.Mock).mockResolvedValue([second]);
    (vault.read as jest.Mock).mockResolvedValue('}{ not json');

    await expect(svc.reload()).resolves.toBeUndefined();

    expect(getConnectorAppRecord('zendesk')?.clientId).toBe('cid');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('zendesk'));
  });

  it('never logs blob content when the blob fails to parse (V8 echoes the INPUT into SyntaxError.message)', async () => {
    // A path holding a RAW secret instead of a JSON envelope is the realistic
    // misconfiguration here, and it is the worst case: V8 renders the whole
    // short input into the message ("Unexpected token 's', "sk_live_…" is not
    // valid JSON"). Logger redaction is key-based and cannot scrub a message
    // string, so the parse error must never reach the log.
    // V8 truncates the echoed window to ~10 characters, so the canary has to
    // sit at the FRONT of the blob or this test passes vacuously — verified by
    // reverting the fix and watching it fail.
    const canary = ['CANARY_sk', 'live', '51HxYzSECRET'].join('_');
    (readRepo.find as jest.Mock).mockResolvedValue([buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk' }, new Date(1_000))]);
    (vault.read as jest.Mock).mockResolvedValue(canary);

    await expect(svc.reload()).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalled();
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).not.toContain('CANARY');
    expect(logged).not.toContain(canary);
    // Belt and braces: no leading window of the blob, whatever V8's cut-off is.
    expect(logged).not.toContain(canary.slice(0, 10));
    // The failure is still reported — degraded, not silent.
    expect(logged).toContain('zendesk');
    expect(logged).toContain('not valid JSON');
  });

  it('rejects a well-formed but non-object blob without logging its content', async () => {
    // `JSON.parse` succeeds here, so this exercises the shape branch rather
    // than the parse branch. An array/scalar blob is not a credential envelope.
    (readRepo.find as jest.Mock).mockResolvedValue([buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk' }, new Date(1_000))]);
    (vault.read as jest.Mock).mockResolvedValue('["sk_' + 'live_CANARY_LEAK"]');

    await expect(svc.reload()).resolves.toBeUndefined();

    expect(getConnectorAppRecord('zendesk')).toEqual({ vendor: 'zendesk', enabled: true });
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).not.toContain('CANARY');
    expect(logged).toContain('not a JSON object');
  });

  it('re-reads Vault only when the row changed — an unchanged updatedDate reuses the cached secrets', async () => {
    const at1 = buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk' }, new Date(1_000));
    (readRepo.find as jest.Mock).mockResolvedValue([at1]);
    (vault.read as jest.Mock).mockResolvedValue(JSON.stringify({ clientId: 'cid', clientSecret: 'cs' }));

    await svc.reload();
    expect(vault.read).toHaveBeenCalledTimes(1);

    // Same row, same updatedDate: the 60s sweep must not re-read (each read
    // writes a secret_access_logs row).
    await svc.reload();
    expect(vault.read).toHaveBeenCalledTimes(1);
    expect(getConnectorAppRecord('zendesk')?.clientSecret).toBe('cs');

    // Bumped updatedDate: the credentials may have been rotated, so re-read.
    (readRepo.find as jest.Mock).mockResolvedValue([buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk' }, new Date(2_000))]);
    (vault.read as jest.Mock).mockResolvedValue(JSON.stringify({ clientId: 'cid2', clientSecret: 'cs2' }));

    await svc.reload();
    expect(vault.read).toHaveBeenCalledTimes(2);
    expect(getConnectorAppRecord('zendesk')).toEqual(expect.objectContaining({ clientId: 'cid2', clientSecret: 'cs2' }));
  });

  it('retries the Vault read on the next reload after a failure (a failed read must not mark the row as read)', async () => {
    const row = buildRow('zendesk', { credentialsVaultPath: 'connector-apps/zendesk' }, new Date(1_000));
    (readRepo.find as jest.Mock).mockResolvedValue([row]);
    (vault.read as jest.Mock).mockRejectedValueOnce(new Error('vault down')).mockResolvedValue(JSON.stringify({ clientId: 'cid' }));

    await svc.reload();
    expect(getConnectorAppRecord('zendesk')?.clientId).toBeUndefined();

    await svc.reload();
    expect(vault.read).toHaveBeenCalledTimes(2);
    expect(getConnectorAppRecord('zendesk')?.clientId).toBe('cid');
  });

  // The mutation service (admin CRUD) emits both names; two stacked @OnEvent
  // decorators only work because the decorator EXTENDS its metadata array
  // rather than replacing it. Assert the wiring directly — a silently-dropped
  // listener would leave every other svc instance's cache to the 60s sweep and
  // this one's to nothing at all.
  it('listens for both connector_app.updated and connector_app.deleted', () => {
    // Read the descriptor's value — that is the exact target @OnEvent decorates.
    // Literal metadata key: @nestjs/event-emitter does not re-export EVENT_LISTENER_METADATA from its root.
    const handler: unknown = Object.getOwnPropertyDescriptor(ConnectorAppConfigService.prototype, 'onMutation')?.value;
    const listeners = Reflect.getMetadata('EVENT_LISTENER_METADATA', handler as object) as Array<{ event: string }> | undefined;
    expect(listeners?.map((l) => l.event).sort()).toEqual(['connector_app.deleted', 'connector_app.updated']);
  });

  it('reloads when a mutation event fires', async () => {
    (readRepo.find as jest.Mock).mockResolvedValue([buildRow('monday', { redirectUri: 'http://m/cb' })]);

    await svc.onMutation();

    expect(getConnectorAppRecord('monday')).toEqual({ vendor: 'monday', enabled: true, redirectUri: 'http://m/cb' });
  });

  it('serializes overlapping reloads so the freshest read is the one that lands', async () => {
    // A mutation event racing the TTL sweep. `slow` starts first; if the two ran
    // in parallel it would publish LAST and bury the newer read.
    let releaseSlow: () => void = () => undefined;
    const slow = new Promise<ConnectorOauthApp[]>((resolve) => {
      releaseSlow = () => resolve([buildRow('monday', { redirectUri: 'http://stale' })]);
    });
    (readRepo.find as jest.Mock).mockReturnValueOnce(slow).mockResolvedValue([buildRow('monday', { redirectUri: 'http://fresh' })]);

    const first = svc.reload();
    const second = svc.reload();
    releaseSlow();
    await Promise.all([first, second]);

    expect(getConnectorAppRecord('monday')?.redirectUri).toBe('http://fresh');
  });

  it('keeps serving reloads after one fails (a failed reload must not wedge the queue)', async () => {
    (readRepo.find as jest.Mock).mockRejectedValueOnce(new Error('db blip')).mockResolvedValue([buildRow('monday')]);

    await expect(svc.reload()).rejects.toThrow('db blip');
    await expect(svc.reload()).resolves.toBeUndefined();

    expect(getConnectorAppRecord('monday')).toEqual({ vendor: 'monday', enabled: true });
  });

  it('boots with an empty snapshot instead of crashing svc when the initial load fails', async () => {
    (readRepo.find as jest.Mock).mockRejectedValue(new Error('relation "connector_oauth_apps" does not exist'));

    await expect(svc.onModuleInit()).resolves.toBeUndefined();

    expect(getConnectorAppRecord('zendesk')).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connector-app'));
    svc.onModuleDestroy();
  });
});
