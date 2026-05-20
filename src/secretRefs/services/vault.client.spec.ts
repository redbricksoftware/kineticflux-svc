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

    const v = await client.read('orgs/org-1/sr-1', baseCtx);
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

    await client.read('orgs/org-1/sr-1', baseCtx);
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

    await expect(client.read('orgs/org-1/sr-1', baseCtx)).rejects.toThrow(/Vault auth failed/);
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

    await expect(client.read('orgs/org-1/sr-1', baseCtx)).rejects.toThrow();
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

    await client.write('orgs/org-1/sr-1', 'val', baseCtx);
    expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'WRITE', succeeded: true }));
  });

  it('delete happy path records DELETE', async () => {
    const recordAccess = jest.fn();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(204, {});

    await client.delete('orgs/org-1/sr-1', baseCtx);
    expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'DELETE', succeeded: true }));
  });

  // ---------------------------------------------------------------------------
  // Transit methods
  // ---------------------------------------------------------------------------

  describe('transitCreateKey', () => {
    it('POST /v1/transit/keys/<name> with correct body using parent token', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

      await client.transitCreateKey('org-1-kek');

      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/transit/keys/org-1-kek',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Vault-Token': 'hvs.parent' }),
          body: JSON.stringify({ type: 'aes256-gcm96', exportable: false, allow_plaintext_backup: false }),
        }),
      );
    });
  });

  describe('transitEncrypt', () => {
    it('POST /v1/transit/encrypt/<keyName> with base64 plaintext, returns ciphertext', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      const plaintext = Buffer.from('hello world');
      const ciphertext = 'vault:v1:AAABBBCCC';
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { ciphertext } }),
        text: async () => '',
      });

      const result = await client.transitEncrypt('org-1-kek', plaintext);

      expect(result).toBe(ciphertext);
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/transit/encrypt/org-1-kek',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Vault-Token': 'hvs.parent' }),
          body: JSON.stringify({ plaintext: plaintext.toString('base64') }),
        }),
      );
    });

    it('uses parent token when no childToken supplied', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { ciphertext: 'vault:v1:x' } }),
        text: async () => '',
      });

      await client.transitEncrypt('org-1-kek', Buffer.from('data'));
      const [, opts] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect((opts.headers as Record<string, string>)['X-Vault-Token']).toBe('hvs.parent');
    });
  });

  describe('transitDecrypt', () => {
    it('POST /v1/transit/decrypt/<keyName> with ciphertext, returns decoded Buffer', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      const originalText = 'secret value';
      const b64Plaintext = Buffer.from(originalText).toString('base64');
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { plaintext: b64Plaintext } }),
        text: async () => '',
      });

      const result = await client.transitDecrypt('org-1-kek', 'vault:v1:AAABBB', { childToken: 'hvs.child-token' });

      expect(result).toBeInstanceOf(Buffer);
      expect(result.toString()).toBe(originalText);
    });

    it('uses the supplied childToken in X-Vault-Token header, NOT the parent AppRole token', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { plaintext: Buffer.from('val').toString('base64') } }),
        text: async () => '',
      });

      await client.transitDecrypt('org-1-kek', 'vault:v1:AAABBB', { childToken: 'hvs.child-only' });

      const [, opts] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect((opts.headers as Record<string, string>)['X-Vault-Token']).toBe('hvs.child-only');
      // Parent token should never have been fetched
      expect(provider.calls.get).toBe(0);
    });

    it('correct Vault path and body', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { plaintext: Buffer.from('x').toString('base64') } }),
        text: async () => '',
      });

      await client.transitDecrypt('my-key', 'vault:v1:cipher', { childToken: 'hvs.child' });

      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/transit/decrypt/my-key',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ ciphertext: 'vault:v1:cipher' }),
        }),
      );
    });
  });

  describe('transitRotateKey', () => {
    it('POST /v1/transit/keys/<keyName>/rotate using parent token', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

      await client.transitRotateKey('org-1-kek');

      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/transit/keys/org-1-kek/rotate',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Vault-Token': 'hvs.parent' }),
        }),
      );
    });
  });

  describe('transitConfigKey', () => {
    it('POST /v1/transit/keys/<keyName>/config with min_decryption_version', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}), text: async () => '' });

      await client.transitConfigKey('org-1-kek', { minDecryptionVersion: 2 });

      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/transit/keys/org-1-kek/config',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Vault-Token': 'hvs.parent' }),
          body: JSON.stringify({ min_decryption_version: 2 }),
        }),
      );
    });
  });

  describe('writePolicy', () => {
    it('PUT /v1/sys/policies/acl/<name> with the policy body and parent token (#33)', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}), text: async () => '' });

      await client.writePolicy('svc-org-vault-decrypt', 'path "x" { capabilities = ["update"] }');

      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/sys/policies/acl/svc-org-vault-decrypt',
        expect.objectContaining({
          method: 'PUT',
          headers: expect.objectContaining({ 'X-Vault-Token': 'hvs.parent' }),
          body: JSON.stringify({ policy: 'path "x" { capabilities = ["update"] }' }),
        }),
      );
    });

    it('URL-encodes the policy name to prevent path-injection', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}), text: async () => '' });

      await client.writePolicy('weird name/with slashes', 'x');

      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/sys/policies/acl/weird%20name%2Fwith%20slashes',
        expect.any(Object),
      );
    });

    it('throws on non-2xx response so the boot-time provisioner fails fast', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}), text: async () => '' });

      await expect(client.writePolicy('p', 'x')).rejects.toThrow(/Vault writePolicy\(p\) failed \(503\)/);
    });
  });

  // ---------------------------------------------------------------------------
  // KV v2 methods
  // ---------------------------------------------------------------------------

  describe('kvWriteVersion', () => {
    it('POST /v1/secret/data/<path> and returns version', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { version: 3 } }),
        text: async () => '',
      });

      const result = await client.kvWriteVersion('orgs/org-1/sr-1', 'my-secret-value');

      expect(result).toEqual({ version: 3 });
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/secret/data/orgs/org-1/sr-1',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ data: { value: 'my-secret-value' } }),
        }),
      );
    });
  });

  describe('kvReadVersion', () => {
    it('GET /v1/secret/data/<path> without version returns value + version', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { data: { value: 'secret123' }, metadata: { version: 5 } } }),
        text: async () => '',
      });

      const result = await client.kvReadVersion('orgs/org-1/sr-1');

      expect(result).toEqual({ value: 'secret123', version: 5 });
      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/secret/data/orgs/org-1/sr-1', expect.objectContaining({ method: 'GET' }));
    });

    it('GET with version appends ?version=N query param', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { data: { value: 'old-secret' }, metadata: { version: 2 } } }),
        text: async () => '',
      });

      await client.kvReadVersion('orgs/org-1/sr-1', 2);

      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/secret/data/orgs/org-1/sr-1?version=2', expect.anything());
    });

    it('throws NotFoundException on Vault 404 (path has no data)', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}), text: async () => '' });

      await expect(client.kvReadVersion('orgs/org-1/missing')).rejects.toMatchObject({ status: 404 });
    });

    it('throws InternalServerErrorException on non-404 Vault failure', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}), text: async () => '' });

      await expect(client.kvReadVersion('orgs/org-1/sr-1')).rejects.toMatchObject({ status: 500 });
    });
  });

  describe('kvRollback', () => {
    it('fetches old version then writes it as new current version', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      // First call: read old version
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { data: { value: 'rollback-value' }, metadata: { version: 2 } } }),
        text: async () => '',
      });
      // Second call: write as new current
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { version: 6 } }),
        text: async () => '',
      });

      await client.kvRollback('orgs/org-1/sr-1', 2);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      // First call reads the target version
      expect(fetchSpy.mock.calls[0][0]).toBe('http://v/v1/secret/data/orgs/org-1/sr-1?version=2');
      // Second call writes it as new current
      expect(fetchSpy.mock.calls[1][0]).toBe('http://v/v1/secret/data/orgs/org-1/sr-1');
      const [, writeOpts] = fetchSpy.mock.calls[1] as [string, RequestInit];
      expect(writeOpts.method).toBe('POST');
      expect(JSON.parse(writeOpts.body as string)).toEqual({ data: { value: 'rollback-value' } });
    });
  });

  describe('kvDestroyVersions', () => {
    it('POST /v1/secret/destroy/<path> with versions array', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}), text: async () => '' });

      await client.kvDestroyVersions('orgs/org-1/sr-1', [1, 2, 3]);

      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/secret/destroy/orgs/org-1/sr-1',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ versions: [1, 2, 3] }),
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Identity + Token methods
  // ---------------------------------------------------------------------------

  describe('identityCreateEntity', () => {
    it('POST /v1/identity/entity with name + metadata, returns entityId', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { id: 'entity-abc-123' } }),
        text: async () => '',
      });

      const result = await client.identityCreateEntity('org-1-entity', { org_id: 'org-1' });

      expect(result).toEqual({ entityId: 'entity-abc-123' });
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/identity/entity',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Vault-Token': 'hvs.parent' }),
          body: JSON.stringify({ name: 'org-1-entity', metadata: { org_id: 'org-1' } }),
        }),
      );
    });
  });

  describe('tokenCreate', () => {
    it('POST /v1/auth/token/create with policies/metadata/ttl, returns clientToken', async () => {
      const recordAccess = jest.fn();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ auth: { client_token: 'hvs.child-minted' } }),
        text: async () => '',
      });

      const result = await client.tokenCreate({
        policies: ['org-1-transit-decrypt'],
        metadata: { org_id: 'org-1' },
        ttlSeconds: 300,
      });

      expect(result).toEqual({ clientToken: 'hvs.child-minted' });
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/auth/token/create',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-Vault-Token': 'hvs.parent' }),
          body: JSON.stringify({
            policies: ['org-1-transit-decrypt'],
            meta: { org_id: 'org-1' },
            ttl: '300s',
          }),
        }),
      );
    });
  });
});
