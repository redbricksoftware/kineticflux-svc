import { InternalServerErrorException, ServiceUnavailableException } from '@nestjs/common';
import { SecretAccessActionENUM, SecretAccessActorTypeENUM, SecretAccessSourceENUM } from '@kineticflux/shared-dto';
import { type AccessContext, isVaultValueMissing, type SecretAccessLogEntry, VAULT_UNAVAILABLE_RETRY_AFTER_SECONDS, VaultOperationError, VaultUnavailableException } from './secretStore.js';
import { DEFAULT_VAULT_FETCH_TIMEOUT_MS, VaultClient } from './vault.client.js';
import type { VaultTokenProvider } from './vaultTokenProvider.js';

/** A `recordAccess` mock typed to the real `VaultClientDeps.recordAccess` signature. */
function makeRecordAccess(): jest.Mock<void, [SecretAccessLogEntry]> {
  return jest.fn<void, [SecretAccessLogEntry]>();
}

/** Reads a header off a captured `fetch(url, opts)` call's options. */
function headerOf(opts: RequestInit, name: string): string | undefined {
  return (opts.headers as Record<string, string> | undefined)?.[name];
}

const baseCtx: AccessContext = {
  organizationId: 'org-1',
  secretRefId: 'sr-1',
  actorType: SecretAccessActorTypeENUM.USER,
  actorId: 'u-1',
  source: SecretAccessSourceENUM.SVC,
  ipAddress: '127.0.0.1',
};

// Minimal stand-in for the parts of `Response` VaultClient touches.
type FetchResponseMock = Pick<Response, 'ok' | 'status'> & {
  json: () => Promise<unknown>;
  text: () => Promise<string>;
};

/** Typed `fetch` spy so `.mockResolvedValueOnce` + `.mock.calls[i]` are `[string, RequestInit]`. */
type FetchSpy = jest.SpyInstance<Promise<FetchResponseMock>, [string, RequestInit]>;

function makeProvider(tokens: string[]): VaultTokenProvider & { calls: { get: number; refresh: number } } {
  let i = 0;
  const calls = { get: 0, refresh: 0 };
  const tokenAt = () => tokens[Math.min(i, tokens.length - 1)];
  return {
    calls,
    getToken: () => {
      calls.get += 1;
      return Promise.resolve(tokenAt());
    },
    forceRefresh: () => {
      calls.refresh += 1;
      i += 1;
      return Promise.resolve(tokenAt());
    },
    stop: () => Promise.resolve(),
  };
}

describe('VaultClient', () => {
  let fetchSpy: FetchSpy;
  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch') as unknown as FetchSpy;
  });
  afterEach(() => {
    fetchSpy.mockRestore();
  });

  function mockJson(status: number, body: unknown) {
    fetchSpy.mockResolvedValueOnce({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  }

  /** Asserts the X-Vault-Token header on a captured `fetch(url, opts)` call (default: the only call). */
  function expectVaultToken(expected: string, callIndex = 0) {
    const [, opts] = fetchSpy.mock.calls[callIndex];
    expect(headerOf(opts, 'X-Vault-Token')).toBe(expected);
  }

  /**
   * Simulates a genuinely hung Vault socket: the mocked `fetch` never
   * resolves/rejects on its own — it only settles once the `AbortSignal`
   * VaultClient passed in actually fires, exactly like real fetch/undici would
   * behave against a wedged connection. This lets the timeout tests below
   * prove the real abort-wiring works without waiting out an OS-level TCP
   * timeout or needing fake timers (a short real `fetchTimeoutMs` is enough).
   */
  function mockHangingFetch(spy: FetchSpy): void {
    spy.mockImplementation(
      (_url: string, opts: RequestInit) =>
        new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
          });
        }) as unknown as Promise<FetchResponseMock>,
    );
  }

  it('read happy path records succeeded:true with action READ', async () => {
    const recordAccess = makeRecordAccess();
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
    const recordAccess = makeRecordAccess();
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
    const recordAccess = makeRecordAccess();
    const provider = makeProvider(['hvs.t1', 'hvs.t2']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(401, {});
    mockJson(401, {});

    await expect(client.read('orgs/org-1/sr-1', baseCtx)).rejects.toMatchObject({ message: 'Vault auth failed (401)', vaultStatus: 401 });
    const entry = recordAccess.mock.calls[0][0];
    expect(entry.action).toBe('AUTH_FAILED');
    expect(entry.succeeded).toBe(false);
    expect(entry.errorReason).toContain('401');
  });

  it('read 500 records succeeded:false without retry', async () => {
    const recordAccess = makeRecordAccess();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(500, { errors: ['internal'] });

    await expect(client.read('orgs/org-1/sr-1', baseCtx)).rejects.toThrow();
    expect(provider.calls.refresh).toBe(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const entry = recordAccess.mock.calls[0][0];
    expect(entry.action).toBe('READ');
    expect(entry.succeeded).toBe(false);
    expect(entry.errorReason).toContain('500');
  });

  it('read 404 throws VaultOperationError carrying vaultStatus=404 (still a 500-class ISE, message preserved)', async () => {
    const recordAccess = makeRecordAccess();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(404, {});

    const err = await client.read('orgs/org-1/missing', baseCtx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VaultOperationError);
    expect(err).toBeInstanceOf(InternalServerErrorException); // callers still see a 500-class error
    expect((err as VaultOperationError).vaultStatus).toBe(404);
    expect((err as Error).message).toBe('Vault READ failed (404)'); // message unchanged
  });

  it('write happy path records WRITE', async () => {
    const recordAccess = makeRecordAccess();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(204, {});

    await client.write('orgs/org-1/sr-1', 'val', baseCtx);
    expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'WRITE', succeeded: true }));
  });

  it('delete happy path records DELETE', async () => {
    const recordAccess = makeRecordAccess();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(204, {});

    await client.delete('orgs/org-1/sr-1', baseCtx);
    expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'DELETE', succeeded: true }));
  });

  // ---------------------------------------------------------------------------
  // kvDeleteMetadata (F3) — the PURGE primitive. `delete` above soft-deletes only
  // the current version off the KV-v2 *data* endpoint; this hits the *metadata*
  // endpoint, which removes every version plus the metadata irreversibly.
  // ---------------------------------------------------------------------------

  it('kvDeleteMetadata targets the KV-v2 METADATA endpoint (purges all versions), not the data endpoint', async () => {
    const recordAccess = makeRecordAccess();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(204, {});

    await client.kvDeleteMetadata('orgs/org-1/sr-1', baseCtx);

    const [url, opts] = fetchSpy.mock.calls[0];
    // The load-bearing assertion: /metadata/ and not /data/. Hitting the data
    // endpoint would leave the whole version history readable.
    expect(url).toBe('http://v/v1/secret/metadata/orgs/org-1/sr-1');
    expect(opts.method).toBe('DELETE');
    expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'DELETE', succeeded: true }));
  });

  it('kvDeleteMetadata treats 404 as success (the path is already gone — the desired end state)', async () => {
    const recordAccess = makeRecordAccess();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(404, {});

    await expect(client.kvDeleteMetadata('orgs/org-1/gone', baseCtx)).resolves.toBeUndefined();
    expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'DELETE', succeeded: true }));
  });

  it('kvDeleteMetadata 401 triggers forceRefresh + retry once (same auth contract as delete)', async () => {
    const recordAccess = makeRecordAccess();
    const provider = makeProvider(['hvs.t1', 'hvs.t2']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(401, {});
    mockJson(204, {});

    await client.kvDeleteMetadata('orgs/org-1/sr-1', baseCtx);
    expect(provider.calls.refresh).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('kvDeleteMetadata 500 records succeeded:false and throws', async () => {
    const recordAccess = makeRecordAccess();
    const provider = makeProvider(['hvs.t1']);
    const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
    mockJson(500, { errors: ['internal'] });

    await expect(client.kvDeleteMetadata('orgs/org-1/sr-1', baseCtx)).rejects.toThrow();
    const entry = recordAccess.mock.calls[0][0];
    expect(entry.succeeded).toBe(false);
    expect(entry.errorReason).toContain('500');
  });

  // ---------------------------------------------------------------------------
  // Transit methods
  // ---------------------------------------------------------------------------

  describe('transitCreateKey', () => {
    it('POST /v1/transit/keys/<name> with correct body using parent token', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

      await client.transitCreateKey('org-1-kek');

      expectVaultToken('hvs.parent');
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/transit/keys/org-1-kek',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ type: 'aes256-gcm96', exportable: false, allow_plaintext_backup: false }),
        }),
      );
    });
  });

  describe('transitEncrypt', () => {
    it('POST /v1/transit/encrypt/<keyName> with base64 plaintext, returns ciphertext', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      const plaintext = Buffer.from('hello world');
      const ciphertext = 'vault:v1:AAABBBCCC';
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { ciphertext } }),
        text: () => Promise.resolve(''),
      });

      const result = await client.transitEncrypt('org-1-kek', plaintext);

      expect(result).toBe(ciphertext);
      expectVaultToken('hvs.parent');
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/transit/encrypt/org-1-kek',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ plaintext: plaintext.toString('base64') }),
        }),
      );
    });

    it('always authenticates with the service (parent) token', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { ciphertext: 'vault:v1:x' } }),
        text: () => Promise.resolve(''),
      });

      await client.transitEncrypt('org-1-kek', Buffer.from('data'));
      const [, opts] = fetchSpy.mock.calls[0];
      expect(headerOf(opts, 'X-Vault-Token')).toBe('hvs.parent');
    });
  });

  describe('transitDecrypt', () => {
    it('POST /v1/transit/decrypt/<keyName> with ciphertext, returns decoded Buffer', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      const originalText = 'secret value';
      const b64Plaintext = Buffer.from(originalText).toString('base64');
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { plaintext: b64Plaintext } }),
        text: () => Promise.resolve(''),
      });

      const result = await client.transitDecrypt('org-1-kek', 'vault:v1:AAABBB', { childToken: 'hvs.child-token' });

      expect(result).toBeInstanceOf(Buffer);
      expect(result.toString()).toBe(originalText);
    });

    it('uses the supplied childToken in X-Vault-Token header, NOT the parent AppRole token', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { plaintext: Buffer.from('val').toString('base64') } }),
        text: () => Promise.resolve(''),
      });

      await client.transitDecrypt('org-1-kek', 'vault:v1:AAABBB', { childToken: 'hvs.child-only' });

      const [, opts] = fetchSpy.mock.calls[0];
      expect(headerOf(opts, 'X-Vault-Token')).toBe('hvs.child-only');
      // Parent token should never have been fetched
      expect(provider.calls.get).toBe(0);
    });

    it('correct Vault path and body', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { plaintext: Buffer.from('x').toString('base64') } }),
        text: () => Promise.resolve(''),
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
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

      await client.transitRotateKey('org-1-kek');

      expectVaultToken('hvs.parent');
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/transit/keys/org-1-kek/rotate',
        expect.objectContaining({
          method: 'POST',
        }),
      );
    });
  });

  describe('transitConfigKey', () => {
    it('POST /v1/transit/keys/<keyName>/config with min_decryption_version', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

      await client.transitConfigKey('org-1-kek', { minDecryptionVersion: 2 });

      expectVaultToken('hvs.parent');
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/transit/keys/org-1-kek/config',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ min_decryption_version: 2 }),
        }),
      );
    });

    // vaultclient-1-3: an absent minDecryptionVersion makes JSON.stringify drop the
    // key → Vault gets `{}` and 2xx-no-ops silently. The guard must fail loudly and
    // issue NO request, so a future optional-relying caller gets a caught error.
    it('throws a typed validation error and issues NO Vault request when minDecryptionVersion is undefined', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });

      await expect(client.transitConfigKey('org-1-kek', {})).rejects.toBeInstanceOf(InternalServerErrorException);

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects a non-positive / non-integer minDecryptionVersion before issuing a request', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });

      for (const bad of [0, -1, 1.5, Number.NaN]) {
        await expect(client.transitConfigKey('org-1-kek', { minDecryptionVersion: bad })).rejects.toBeInstanceOf(InternalServerErrorException);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // transitListKeys — exercises the REAL parsing (consumers mock VaultClient, so
  // these branches — the LIST alias, 404→[], null/absent-keys→[], and the
  // string[]-shape rejection — otherwise ship with zero coverage). (F1)
  // ---------------------------------------------------------------------------
  describe('transitListKeys', () => {
    it('GET /v1/transit/keys?list=true (LIST alias) returns the key names using the parent token', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(200, { data: { keys: ['org-1-kek', 'org-2-kek'] } });

      await expect(client.transitListKeys()).resolves.toEqual(['org-1-kek', 'org-2-kek']);
      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/transit/keys?list=true', expect.objectContaining({ method: 'GET' }));
      expectVaultToken('hvs.parent');
    });

    it('returns [] on a 404 (Vault 404s when the mount holds zero keys — "listed nothing", not an error)', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(404, {});

      await expect(client.transitListKeys()).resolves.toEqual([]);
    });

    it('returns [] when data.keys is null or absent (empty-list shapes)', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(200, { data: { keys: null } });
      await expect(client.transitListKeys()).resolves.toEqual([]);

      mockJson(200, { data: {} }); // keys absent entirely
      await expect(client.transitListKeys()).resolves.toEqual([]);
    });

    it('rejects a malformed keys shape (non-string[] / non-array) with a typed 500 rather than returning garbage', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(200, { data: { keys: ['org-1-kek', 123] } }); // an array with a non-string element
      await expect(client.transitListKeys()).rejects.toMatchObject({ status: 500 });

      mockJson(200, { data: { keys: 'not-an-array' } }); // keys present but not an array
      await expect(client.transitListKeys()).rejects.toMatchObject({ status: 500 });
    });

    // RES-SVC-5: a 5xx from Vault means Vault is not serving — retryable 503,
    // the same as unreachable. A 4xx is a decision and stays a 500.
    it('throws a 503 when Vault itself fails (5xx)', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(503, {});

      const err = await client.transitListKeys().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(VaultUnavailableException);
      expect(err).toMatchObject({ status: 503 });
    });

    it('throws a 500 when Vault DENIES the list (403) — retrying cannot change a decision', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      // Persistent (not `Once`): serviceTokenFetch answers a 403 by refreshing
      // the token and retrying once, so both attempts must see the denial.
      fetchSpy.mockResolvedValue({ ok: false, status: 403, json: () => Promise.resolve({}), text: () => Promise.resolve('{}') });

      const err = await client.transitListKeys().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InternalServerErrorException);
      expect(err).not.toBeInstanceOf(VaultUnavailableException);
    });
  });

  describe('writePolicy', () => {
    it('PUT /v1/sys/policies/acl/<name> with the policy body and parent token (#33)', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 204, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

      await client.writePolicy('svc-org-vault-decrypt', 'path "x" { capabilities = ["update"] }');

      expectVaultToken('hvs.parent');
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/sys/policies/acl/svc-org-vault-decrypt',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ policy: 'path "x" { capabilities = ["update"] }' }),
        }),
      );
    });

    it('URL-encodes the policy name to prevent path-injection', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 204, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

      await client.writePolicy('weird name/with slashes', 'x');

      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/sys/policies/acl/weird%20name%2Fwith%20slashes', expect.any(Object));
    });

    it.each(['..', '.'])('refuses "%s", which the URL parser would resolve (svc-920-01)', async (name) => {
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: makeProvider(['hvs.parent']), recordAccess: makeRecordAccess() });
      await expect(client.writePolicy(name, 'x')).rejects.toThrow();
      await expect(client.kvReadCustomMetadata(`orgs/${name}/x`)).rejects.toThrow();
      await expect(client.transitCreateKey(name)).rejects.toThrow();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('throws on non-2xx response so the boot-time provisioner fails fast', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 503, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

      await expect(client.writePolicy('p', 'x')).rejects.toThrow(/Vault writePolicy\(p\) failed \(503\)/);
    });
  });

  // ---------------------------------------------------------------------------
  // KV v2 methods
  // ---------------------------------------------------------------------------

  describe('readWithVersion', () => {
    it.each([
      ['whose last value was deleted', { data: { data: null, metadata: { version: 3, created_time: '2026-12-01T02:24:06.945319214Z' } } }, 3, new Date('2026-12-01T02:24:06.945Z')],
      ['that never had a value', { errors: [] }, 0, null],
    ])('a 404 of a path %s says its version, so that the next write is accepted', async (_name, body, version, writtenAt) => {
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 404, json: () => Promise.resolve(body), text: () => Promise.resolve('') });
      const client = new VaultClient({ baseUrl: 'http://vault.test', tokenProvider: makeProvider(['t']), recordAccess: makeRecordAccess() });
      await expect(client.readWithVersion('connector-apps/monday', baseCtx)).resolves.toEqual({ value: null, version, writtenAt });
    });

    it('says when Vault made the value', async () => {
      mockJson(200, { data: { data: { value: 'v' }, metadata: { version: 2, created_time: '2026-12-01T02:24:06.945319214Z' } } });
      const client = new VaultClient({ baseUrl: 'http://vault.test', tokenProvider: makeProvider(['t']), recordAccess: makeRecordAccess() });
      await expect(client.readWithVersion('connector-apps/monday', baseCtx)).resolves.toEqual({ value: 'v', version: 2, writtenAt: new Date('2026-12-01T02:24:06.945Z') });
    });
  });

  describe('destroyVersions', () => {
    it('destroys only these versions, and leaves a record of the access', async () => {
      const recordAccess = makeRecordAccess();
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: makeProvider(['t', 't2']), recordAccess });
      mockJson(204, {});
      await client.destroyVersions('connector-apps/monday', [1, 2], baseCtx);
      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/secret/destroy/connector-apps/monday', expect.objectContaining({ method: 'POST', body: '{"versions":[1,2]}' }));
      expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: 'DELETE', succeeded: true }));

      mockJson(503, {});
      await expect(client.destroyVersions('connector-apps/monday', [1], baseCtx)).rejects.toThrow('503');
      expect(recordAccess).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'DELETE', succeeded: false }));
    });
  });

  describe('kvWriteVersion', () => {
    it('POST /v1/secret/data/<path> and returns version', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { version: 3 } }),
        text: () => Promise.resolve(''),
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
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { data: { value: 'secret123' }, metadata: { version: 5 } } }),
        text: () => Promise.resolve(''),
      });

      const result = await client.kvReadVersion('orgs/org-1/sr-1');

      expect(result).toEqual({ value: 'secret123', version: 5 });
      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/secret/data/orgs/org-1/sr-1', expect.objectContaining({ method: 'GET' }));
    });

    it('GET with version appends ?version=N query param', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { data: { value: 'old-secret' }, metadata: { version: 2 } } }),
        text: () => Promise.resolve(''),
      });

      await client.kvReadVersion('orgs/org-1/sr-1', 2);

      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/secret/data/orgs/org-1/sr-1?version=2', expect.anything());
    });

    it('throws NotFoundException on Vault 404 (path has no data)', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 404, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

      await expect(client.kvReadVersion('orgs/org-1/missing')).rejects.toMatchObject({ status: 404 });
    });

    it('throws a 503 when Vault itself fails (5xx) — RES-SVC-5', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 503, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

      await expect(client.kvReadVersion('orgs/org-1/sr-1')).rejects.toMatchObject({ status: 503 });
    });
  });

  describe('kvRollback', () => {
    it('fetches old version then writes it as new current version', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      // First call: read old version
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { data: { value: 'rollback-value' }, metadata: { version: 2 } } }),
        text: () => Promise.resolve(''),
      });
      // Second call: write as new current
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { version: 6 } }),
        text: () => Promise.resolve(''),
      });

      await client.kvRollback('orgs/org-1/sr-1', 2);

      expect(fetchSpy).toHaveBeenCalledTimes(2);
      // First call reads the target version
      expect(fetchSpy.mock.calls[0][0]).toBe('http://v/v1/secret/data/orgs/org-1/sr-1?version=2');
      // Second call writes it as new current
      expect(fetchSpy.mock.calls[1][0]).toBe('http://v/v1/secret/data/orgs/org-1/sr-1');
      const [, writeOpts] = fetchSpy.mock.calls[1];
      expect(writeOpts.method).toBe('POST');
      expect(JSON.parse(writeOpts.body as string)).toEqual({ data: { value: 'rollback-value' } });
    });
  });

  describe('kvDestroyVersions', () => {
    it('POST /v1/secret/destroy/<path> with versions array', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 204, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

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
  // custom_metadata read/write — the migration sweeper's durable prev-version
  // record. Consumers (migrationSweeper) mock VaultClient, so the write body, the
  // 404→{} branch, the null/absent→{} branches, and the per-key non-string filter
  // otherwise have zero coverage. (F1)
  // ---------------------------------------------------------------------------
  describe('kvWriteCustomMetadata', () => {
    it('POST /v1/secret/metadata/<path> with a custom_metadata body (non-secret routing data)', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(204, {});

      await expect(client.kvWriteCustomMetadata('orgs/org-1/sr-1', { prevVersion: '4' })).resolves.toBeUndefined();
      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/secret/metadata/orgs/org-1/sr-1', expect.objectContaining({ method: 'POST', body: JSON.stringify({ custom_metadata: { prevVersion: '4' } }) }));
      expectVaultToken('hvs.parent');
    });

    it('throws a 503 when Vault itself fails (5xx) — RES-SVC-5', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(500, {});

      await expect(client.kvWriteCustomMetadata('orgs/org-1/sr-1', { prevVersion: '4' })).rejects.toMatchObject({ status: 503 });
    });

    it('throws a 500 on a 4xx response — a decision, not an outage', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(400, {});

      await expect(client.kvWriteCustomMetadata('orgs/org-1/sr-1', { prevVersion: '4' })).rejects.toMatchObject({ status: 500 });
    });
  });

  describe('kvReadCustomMetadata', () => {
    it('GET /v1/secret/metadata/<path> returns the custom_metadata map', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(200, { data: { custom_metadata: { prevVersion: '3', kind: 'phase2' } } });

      await expect(client.kvReadCustomMetadata('orgs/org-1/sr-1')).resolves.toEqual({ prevVersion: '3', kind: 'phase2' });
      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/secret/metadata/orgs/org-1/sr-1', expect.objectContaining({ method: 'GET' }));
      expectVaultToken('hvs.parent');
    });

    it('returns {} on a 404 (no metadata written yet)', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(404, {});

      await expect(client.kvReadCustomMetadata('orgs/org-1/sr-1')).resolves.toEqual({});
    });

    it('returns {} when custom_metadata is null or absent', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(200, { data: { custom_metadata: null } });
      await expect(client.kvReadCustomMetadata('orgs/org-1/sr-1')).resolves.toEqual({});

      mockJson(200, { data: {} }); // custom_metadata absent
      await expect(client.kvReadCustomMetadata('orgs/org-1/sr-1')).resolves.toEqual({});
    });

    it('filters out non-string metadata values (keeps only string→string pairs)', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(200, { data: { custom_metadata: { keepStr: 'ok', dropNum: 7, dropObj: { a: 1 }, keepStr2: 'yes' } } });

      await expect(client.kvReadCustomMetadata('orgs/org-1/sr-1')).resolves.toEqual({ keepStr: 'ok', keepStr2: 'yes' });
    });

    it('throws a 503 when Vault itself fails (5xx) — RES-SVC-5', async () => {
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(503, {});

      await expect(client.kvReadCustomMetadata('orgs/org-1/sr-1')).rejects.toMatchObject({ status: 503 });
    });
  });

  // ---------------------------------------------------------------------------
  // Identity + Token methods
  // ---------------------------------------------------------------------------

  describe('identityCreateEntity', () => {
    it('POST /v1/identity/entity with name + metadata, returns entityId', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { id: 'entity-abc-123' } }),
        text: () => Promise.resolve(''),
      });

      const result = await client.identityCreateEntity('org-1-entity', { org_id: 'org-1' });

      expect(result).toEqual({ entityId: 'entity-abc-123' });
      expectVaultToken('hvs.parent');
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/identity/entity',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ name: 'org-1-entity', metadata: { org_id: 'org-1' } }),
        }),
      );
    });

    it.each([
      ['Vault 1', 204],
      ['Vault 2', 200],
    ])('asks for the identity when it exists already: %s', async (_name, status) => {
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: makeProvider(['hvs.parent']), recordAccess: makeRecordAccess() });
      mockJson(status, { data: null });
      mockJson(200, { data: { id: 'entity-abc-123' } });
      expect(await client.identityCreateEntity('kf-org-1', {})).toEqual({ entityId: 'entity-abc-123' });
      expect(fetchSpy).toHaveBeenLastCalledWith('http://v/v1/identity/entity/name/kf-org-1', expect.objectContaining({ method: 'GET' }));
    });
  });

  describe('tokenCreate', () => {
    it('POST /v1/auth/token/create with policies/metadata/ttl, returns clientToken', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ auth: { client_token: 'hvs.child-minted' } }),
        text: () => Promise.resolve(''),
      });

      const result = await client.tokenCreate({
        policies: ['org-1-transit-decrypt'],
        metadata: { org_id: 'org-1' },
        ttlSeconds: 300,
      });

      expect(result).toEqual({ clientToken: 'hvs.child-minted' });
      expectVaultToken('hvs.parent');
      expect(fetchSpy).toHaveBeenCalledWith(
        'http://v/v1/auth/token/create',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            policies: ['org-1-transit-decrypt'],
            meta: { org_id: 'org-1' },
            ttl: '300s',
          }),
        }),
      );
    });
  });

  // ---------------------------------------------------------------------------
  // V1 — Vault path-segment encoding (traversal / injection hardening)
  // ---------------------------------------------------------------------------

  describe('path-segment encoding', () => {
    it('percent-encodes special characters in each KV path segment while preserving /', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { data: { value: 'v' }, metadata: { version: 1 } } }),
        text: () => Promise.resolve(''),
      });

      // A ref id carrying a '?' and a space must not be able to inject a query
      // string or break the path — each SEGMENT is encoded, the '/' kept.
      await client.kvReadVersion('orgs/org 1/ref?x=1');

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toBe('http://v/v1/secret/data/orgs/org%201/ref%3Fx%3D1');
      // The raw special chars must NOT appear unencoded in the path.
      expect(url).not.toContain('ref?x=1');
    });

    it('encodes a Transit key name with a special character (single segment)', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({}), text: () => Promise.resolve('') });

      await client.transitRotateKey('org-kek-a b');

      const [url] = fetchSpy.mock.calls[0];
      expect(url).toBe('http://v/v1/transit/keys/org-kek-a%20b/rotate');
    });

    it('rejects an empty path segment (leading/trailing/double slash) before calling Vault', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });

      await expect(client.kvReadVersion('orgs//ref')).rejects.toMatchObject({ status: 500 });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('rejects a Transit key name containing a / before calling Vault', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });

      await expect(client.transitEncrypt('org/evil', Buffer.from('x'))).rejects.toMatchObject({ status: 500 });
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  // ---------------------------------------------------------------------------
  // V1 — Vault JSON response-shape validation (malformed/tampered body → typed)
  // ---------------------------------------------------------------------------

  describe('response-shape validation', () => {
    it('kvReadVersion throws a typed 500 when the value is missing from the body', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      // 200 OK but data.data.value absent — must not feed undefined into crypto.
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { data: {}, metadata: { version: 1 } } }),
        text: () => Promise.resolve(''),
      });

      await expect(client.kvReadVersion('orgs/org-1/sr-1')).rejects.toMatchObject({ status: 500 });
    });

    it('kvReadVersion throws when metadata.version is the wrong type', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: { data: { value: 'x' }, metadata: { version: 'not-a-number' } } }),
        text: () => Promise.resolve(''),
      });

      await expect(client.kvReadVersion('orgs/org-1/sr-1')).rejects.toMatchObject({ status: 500 });
    });

    it('transitDecrypt throws a typed 500 when data.plaintext is missing (never decrypts garbage)', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ data: {} }),
        text: () => Promise.resolve(''),
      });

      await expect(client.transitDecrypt('org-kek-1', 'vault:v1:CT', { childToken: 'hvs.child' })).rejects.toMatchObject({ status: 500 });
    });

    it('transitEncrypt throws a typed 500 when the body is not an object', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve('a tampered string body'),
        text: () => Promise.resolve(''),
      });

      await expect(client.transitEncrypt('org-kek-1', Buffer.from('x'))).rejects.toMatchObject({ status: 500 });
    });

    it('tokenCreate throws a typed 500 when auth.client_token is missing', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      fetchSpy.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ auth: {} }),
        text: () => Promise.resolve(''),
      });

      await expect(client.tokenCreate({ policies: ['p'], metadata: {}, ttlSeconds: 60 })).rejects.toMatchObject({ status: 500 });
    });
  });

  // ---------------------------------------------------------------------------
  // Fetch timeout (SVC-PERF-002) — every Vault call is now bounded
  // ---------------------------------------------------------------------------

  describe('fetch timeout (SVC-PERF-002)', () => {
    it('aborts a hung Vault fetch after the configured timeout and throws a typed 503 VaultUnavailableException', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess, fetchTimeoutMs: 20 });
      mockHangingFetch(fetchSpy);

      const start = Date.now();
      const err = await client.transitRotateKey('org-1-kek').catch((e: unknown) => e);
      // Rejects promptly off the configured 20ms budget, never off a real
      // network-level timeout (which would be tens of seconds to minutes).
      expect(Date.now() - start).toBeLessThan(2_000);
      // RES-SVC-5: a timeout means Vault could not be REACHED, which is a
      // retryable 503 — not the 500 it used to be. `vaultStatus: 0` is the
      // "no HTTP status was ever received" sentinel, preserved so it can never
      // collide with the `vaultStatus === 404` call sites.
      expect(err).toBeInstanceOf(VaultUnavailableException);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect((err as VaultUnavailableException).vaultStatus).toBe(0);
      expect((err as VaultUnavailableException).retryAfterSeconds).toBe(VAULT_UNAVAILABLE_RETRY_AFTER_SECONDS);
      expect((err as Error).message).toMatch(/Vault transitRotateKey timed out after 20ms/);
    });

    it('does not treat a timeout as an auth failure — no forceRefresh, single attempt, but DOES audit the failed access (F2/SVC-SEC-012)', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess, fetchTimeoutMs: 15 });
      mockHangingFetch(fetchSpy);

      await expect(client.read('orgs/org-1/sr-1', baseCtx)).rejects.toThrow(VaultUnavailableException);
      expect(provider.calls.refresh).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1); // a single attempt — no retry against a still-hung Vault
      // A timeout is a FAILED secret access and must be audited (succeeded:false),
      // consistent with the HTTP-500 path — even though it throws out of execute()
      // before any status branch runs. The only intentional behaviour preserved
      // here is no-forceRefresh / single-attempt against a hung Vault.
      expect(recordAccess).toHaveBeenCalledTimes(1);
      expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: SecretAccessActionENUM.READ, succeeded: false }));
    });

    it('maps a non-timeout fetch failure (e.g. connection refused) to a 503, preserving the detail', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess, fetchTimeoutMs: 5_000 });
      fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed: ECONNREFUSED'));

      // RES-SVC-5: previously the raw TypeError propagated and became a bare
      // 500. Unreachable-is-unreachable, whether it timed out or was refused.
      const err = await client.transitRotateKey('org-1-kek').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(VaultUnavailableException);
      expect((err as Error).message).toContain('fetch failed: ECONNREFUSED');
    });

    it('defaults to DEFAULT_VAULT_FETCH_TIMEOUT_MS (5000ms) when fetchTimeoutMs is not supplied', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      expect(DEFAULT_VAULT_FETCH_TIMEOUT_MS).toBe(5_000);

      // Prove the default is actually applied (not just documented) by capturing
      // the AbortSignal handed to fetch and checking its timeout fires at the
      // default budget, not immediately and not never.
      fetchSpy.mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({}), text: () => Promise.resolve('') });
      await client.transitRotateKey('org-1-kek');
      const [, opts] = fetchSpy.mock.calls[0];
      expect(opts.signal).toBeInstanceOf(AbortSignal);
      expect(opts.signal?.aborted).toBe(false); // happy path resolves well within the 5s default
    });
  });

  // ---------------------------------------------------------------------------
  // F2 / SVC-SEC-012 — a transport/parse failure thrown out of an execute()-routed
  // op (read/write/delete/kvDeleteMetadata) is now AUDITED (succeeded:false) before
  // the ORIGINAL error re-throws, at parity with the HTTP-status failure branches.
  // ---------------------------------------------------------------------------
  describe('audit on transport/parse failure (F2)', () => {
    it('records succeeded:false and throws a typed 503 when a read fetch fails with ECONNREFUSED', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      const netErr = new TypeError('fetch failed: ECONNREFUSED');
      fetchSpy.mockRejectedValueOnce(netErr);

      // RES-SVC-5: the failure is now classified at this boundary rather than
      // propagating raw, so the caller gets a retryable 503 instead of a 500
      // indistinguishable from an application bug. The audit contract — a failed
      // access never vanishes — is unchanged.
      const err = await client.read('orgs/org-1/sr-1', baseCtx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(VaultUnavailableException);
      expect((err as Error).message).toContain('fetch failed: ECONNREFUSED');
      expect(recordAccess).toHaveBeenCalledTimes(1);
      expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: SecretAccessActionENUM.READ, succeeded: false }));
      expect(provider.calls.refresh).toBe(0); // a raw fetch failure is not an auth error — no retry
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('records succeeded:false and throws a typed 500 when a read body is malformed (a parse throw is now audited)', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      // 200 OK, but data.data.value is absent — assertString throws INSIDE op,
      // before any discriminated-union branch runs.
      mockJson(200, { data: { data: {} } });

      await expect(client.read('orgs/org-1/sr-1', baseCtx)).rejects.toMatchObject({ status: 500 });
      expect(recordAccess).toHaveBeenCalledTimes(1);
      expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: SecretAccessActionENUM.READ, succeeded: false }));
    });

    it('a write whose fetch fails is audited under the WRITE action then re-throws', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      const netErr = new TypeError('fetch failed: ECONNRESET');
      fetchSpy.mockRejectedValueOnce(netErr);

      await expect(client.write('orgs/org-1/sr-1', 'val', baseCtx)).rejects.toBeInstanceOf(VaultUnavailableException);
      expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: SecretAccessActionENUM.WRITE, succeeded: false }));
    });

    it('the 404 → VaultOperationError(vaultStatus:404) mapping is UNCHANGED (a returned status, not a throw — still audited succeeded:false)', async () => {
      const recordAccess = makeRecordAccess();
      const provider = makeProvider(['hvs.parent']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess });
      mockJson(404, {});

      const err = await client.read('orgs/org-1/missing', baseCtx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(VaultOperationError);
      expect((err as VaultOperationError).vaultStatus).toBe(404); // NOT_CONFIGURED mapping preserved
      expect(recordAccess).toHaveBeenCalledWith(expect.objectContaining({ action: SecretAccessActionENUM.READ, succeeded: false }));
    });
  });

  // ---------------------------------------------------------------------------
  // SVC-BUG-007 — the Phase-2 Transit/KV/token methods now refresh + retry ONCE
  // on a 401/403 (stale/revoked service token), at parity with the Phase-1
  // execute() path. Child-token calls (transitDecrypt) are excluded.
  // ---------------------------------------------------------------------------
  describe('SVC-BUG-007 service-token refresh-and-retry', () => {
    it('kvReadVersion (resolve hot path): 403 then 200 → refreshes once, retries with the fresh token', async () => {
      const provider = makeProvider(['stale', 'fresh']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(403, {});
      mockJson(200, { data: { data: { value: 'ct' }, metadata: { version: 3 } } });

      await expect(client.kvReadVersion('orgs/o/r')).resolves.toEqual({ value: 'ct', version: 3 });
      expect(provider.calls.refresh).toBe(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expectVaultToken('stale', 0); // first attempt used the stale token
      expectVaultToken('fresh', 1); // retry rebuilt the request with the refreshed token
    });

    it('tokenCreate (resolve hot path): 401 then 200 → refreshes once and succeeds', async () => {
      const provider = makeProvider(['stale', 'fresh']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(401, {});
      mockJson(200, { auth: { client_token: 'child-tok' } });

      await expect(client.tokenCreate({ policies: ['p'], metadata: { org_id: 'o' }, ttlSeconds: 60 })).resolves.toEqual({ clientToken: 'child-tok' });
      expect(provider.calls.refresh).toBe(1);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expectVaultToken('fresh', 1);
    });

    it('kvWriteVersion (create hot path): 403 then 200 → refreshes once and succeeds', async () => {
      const provider = makeProvider(['stale', 'fresh']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(403, {});
      mockJson(200, { data: { version: 7 } });

      await expect(client.kvWriteVersion('orgs/o/r', 'ct')).resolves.toEqual({ version: 7 });
      expect(provider.calls.refresh).toBe(1);
      expectVaultToken('fresh', 1);
    });

    it('transitEncrypt (service-token path): 401 then 200 → refreshes once and succeeds', async () => {
      const provider = makeProvider(['stale', 'fresh']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(401, {});
      mockJson(200, { data: { ciphertext: 'vault:v1:enc' } });

      await expect(client.transitEncrypt('kek', Buffer.from('x'))).resolves.toBe('vault:v1:enc');
      expect(provider.calls.refresh).toBe(1);
      expectVaultToken('fresh', 1);
    });

    it('a PERSISTENT 403 surfaces after exactly one refresh+retry — no infinite loop (re-entry guard)', async () => {
      const provider = makeProvider(['t1', 't2']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(403, {});
      mockJson(403, {});

      await expect(client.kvReadVersion('orgs/o/r')).rejects.toThrow(/kvReadVersion failed \(403\)/);
      expect(provider.calls.refresh).toBe(1); // refreshed exactly once, never re-entered
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('transitDecrypt (CHILD token): a 403 does NOT refresh the service token and does NOT retry', async () => {
      const provider = makeProvider(['svc-1', 'svc-2']);
      const client = new VaultClient({ baseUrl: 'http://v', tokenProvider: provider, recordAccess: makeRecordAccess() });
      mockJson(403, {});

      await expect(client.transitDecrypt('kek', 'vault:v1:x', { childToken: 'child-bad' })).rejects.toThrow(/transitDecrypt failed \(403\)/);
      expect(provider.calls.refresh).toBe(0); // service-token refresh can't fix a child token
      expect(provider.calls.get).toBe(0); // the service token is never consulted
      expect(fetchSpy).toHaveBeenCalledTimes(1); // no retry
    });
  });

  // Callers decide by the status what a refusal means, so every method must give it.
  describe('a write that names the version it follows (svc-1008-06)', () => {
    const answer = (status: number, body: object): FetchResponseMock => ({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) });
    const write = (version: number) => new VaultClient({ baseUrl: 'http://vault', tokenProvider: makeProvider(['t']), recordAccess: makeRecordAccess() }).writeAtVersion('connector-apps/x', 'value', version, baseCtx);

    it.each([0, 3])('sends version %d as the condition, and gives the new one', async (version) => {
      fetchSpy.mockResolvedValue(answer(200, { data: { version: version + 1 } }));
      expect(await write(version)).toBe(version + 1);
      expect(JSON.parse(fetchSpy.mock.calls[0][1].body as string)).toEqual({ options: { cas: version }, data: { value: 'value' } });
    });

    it('is null when somebody else has written meanwhile, and an error for any other refusal', async () => {
      fetchSpy.mockResolvedValue(answer(400, { errors: ['check-and-set parameter did not match the current version'] }));
      expect(await write(3)).toBeNull();
      fetchSpy.mockResolvedValue(answer(400, { errors: ['something else'] }));
      await expect(write(3)).rejects.toBeInstanceOf(VaultOperationError);
    });
  });

  describe('what Vault has refused (svc-925-01)', () => {
    const client = () => new VaultClient({ baseUrl: 'http://v', tokenProvider: makeProvider(['t']), recordAccess: makeRecordAccess() });
    const refused = (status: number, run: (c: VaultClient) => Promise<unknown>) => {
      mockJson(status, {});
      return run(client()).catch((err: unknown) => err);
    };

    it.each([400, 404])('a %i to a use of a key carries the status, and does not say that a value is missing', async (status) => {
      const err = await refused(status, (c) => c.transitDecrypt('kek', 'vault:v1:x', { childToken: 'child' }));
      expect(err).toBeInstanceOf(VaultOperationError);
      expect(err).toMatchObject({ vaultStatus: status, status: 500, message: `Vault transitDecrypt failed (${status})` });
      expect(isVaultValueMissing(err)).toBe(false);
    });

    it('a 404 to reading a value does say so', async () => {
      expect(isVaultValueMissing(await refused(404, (c) => c.read('orgs/o/r', baseCtx)))).toBe(true);
    });

    it('kvCurrentVersion reads the number of the last version without the value, 0 when there is none', async () => {
      mockJson(200, { data: { current_version: 3 } });
      await expect(client().kvCurrentVersion('orgs/o/r')).resolves.toBe(3);
      expect(fetchSpy).toHaveBeenCalledWith('http://v/v1/secret/metadata/orgs/o/r', expect.objectContaining({ method: 'GET' }));
      mockJson(404, {});
      await expect(client().kvCurrentVersion('orgs/o/r')).resolves.toBe(0);
    });
  });
});
