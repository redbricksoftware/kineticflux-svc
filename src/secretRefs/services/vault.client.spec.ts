import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { VaultClient, type AccessContext } from './vault.client';
import type { VaultTokenProvider } from './vaultTokenProvider';

const baseCtx: AccessContext = {
  organizationId: 'org-1',
  secretRefId: 'sr-1',
  actorType: SecretAccessActorTypeENUM.USER,
  actorId: 'u-1',
  source: SecretAccessSourceENUM.SVC,
  ipAddress: '127.0.0.1',
};

function makeProvider(tokens: string[]): VaultTokenProvider & { calls: { get: number; refresh: number } } {
  let i = 0;
  const calls = { get: 0, refresh: 0 };
  return {
    calls,
    getToken: async () => {
      calls.get += 1;
      return tokens[Math.min(i, tokens.length - 1)];
    },
    forceRefresh: async () => {
      calls.refresh += 1;
      i += 1;
      return tokens[Math.min(i, tokens.length - 1)];
    },
    stop: async () => {},
  };
}

describe('VaultClient', () => {
  let fetchSpy: jest.SpyInstance;
  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });

  function mockJson(status: number, body: unknown) {
    fetchSpy.mockResolvedValueOnce({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
  }

  it('read happy path records succeeded:true with action READ', async () => {
    const recordAccess = jest.fn();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(200, { data: { data: { value: 'plaintext' } } });

    const v = await client.read('secret/data/orgs/org-1/sr-1', baseCtx);
    expect(v).toBe('plaintext');
    expect(recordAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        action: SecretAccessActionENUM.READ,
        succeeded: true,
        organizationId: 'org-1',
        secretRefId: 'sr-1',
      }),
    );
  });

  it('read 401 triggers forceRefresh + retry once', async () => {
    const recordAccess = jest.fn();
    const provider = makeProvider(['hvs.t1', 'hvs.t2']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(401, {});
    mockJson(200, { data: { data: { value: 'p' } } });

    await client.read('secret/data/orgs/org-1/sr-1', baseCtx);
    expect(provider.calls.refresh).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(recordAccess).toHaveBeenCalledTimes(1); // only on success
    expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'READ', succeeded: true }));
  });

  it('two consecutive 401s record AUTH_FAILED and throw', async () => {
    const recordAccess = jest.fn();
    const provider = makeProvider(['hvs.t1', 'hvs.t2']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(401, {});
    mockJson(401, {});

    await expect(client.read('secret/data/orgs/org-1/sr-1', baseCtx)).rejects.toThrow(/Vault auth failed/);
    expect(recordAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'AUTH_FAILED',
        succeeded: false,
        errorReason: expect.stringContaining('401'),
      }),
    );
  });

  it('read 500 records succeeded:false without retry', async () => {
    const recordAccess = jest.fn();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(500, { errors: ['internal'] });

    await expect(client.read('secret/data/orgs/org-1/sr-1', baseCtx)).rejects.toThrow();
    expect(provider.calls.refresh).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(recordAccess).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'READ',
        succeeded: false,
        errorReason: expect.stringContaining('500'),
      }),
    );
  });

  it('write happy path records WRITE', async () => {
    const recordAccess = jest.fn();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(204, {});

    await client.write('secret/data/orgs/org-1/sr-1', 'val', baseCtx);
    expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'WRITE', succeeded: true }));
  });

  it('delete happy path records DELETE', async () => {
    const recordAccess = jest.fn();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(204, {});

    await client.delete('secret/data/orgs/org-1/sr-1', baseCtx);
    expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'DELETE', succeeded: true }));
  });
});
