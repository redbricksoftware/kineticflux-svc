// svc/src/oauth/services/oauthClient.service.spec.ts
import { InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { Test } from '@nestjs/testing';
import { UnauthorizedException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthClientKindENUM } from '@kineticflux/shared-dto/enums/oauthClient.enum';
import { jest as jestEsm } from '@jest/globals';
import { OauthAuditService } from './oauthAudit.service.js';

// Argon2 is slow — replace with a fast in-test stub, same pattern as
// agents.service.spec.ts. `unstable_mockModule` lives on the '@jest/globals'
// jest object (not the ambient @types/jest one) and must run BEFORE the
// module under test is imported (dynamic import below), so the real argon2
// module namespace (frozen — jest.spyOn on it throws "Cannot assign to read
// only property") is never touched.
const argon2Hash = jest.fn((plain: string) => Promise.resolve(`hashed:${plain}`));
const argon2Verify = jest.fn((hash: string, plain: string) => Promise.resolve(hash === `hashed:${plain}`));
jestEsm.unstable_mockModule('argon2', () => ({
  hash: argon2Hash,
  verify: argon2Verify,
  argon2id: 2,
}));

const { OAuthClientService } = await import('./oauthClient.service.js');

/**
 * Map-backed fake repository — real find/save/update semantics against a
 * shared store, not identity-only jest.fn() stubs. Read and write "repos"
 * share the same underlying Map (mirrors a primary+replica pair without
 * modeling replica lag, which is irrelevant to this service's unit tests).
 */
function makeRepoMock(store: Map<string, OAuthClient>) {
  return {
    findOne: jest.fn(({ where }: { where: { clientId: string } }) => Promise.resolve(store.get(where.clientId) ?? null)),
    save: jest.fn((row: Partial<OAuthClient>) => {
      const saved = { ...row } as OAuthClient;
      store.set(saved.clientId, saved);
      return Promise.resolve(saved);
    }),
    update: jest.fn(({ clientId }: { clientId: string }, partial: Partial<OAuthClient>) => {
      const existing = store.get(clientId);
      if (existing) store.set(clientId, { ...existing, ...partial });
      return Promise.resolve({ affected: existing ? 1 : 0, raw: [], generatedMaps: [] });
    }),
  };
}

describe('OAuthClientService', () => {
  let service: InstanceType<typeof OAuthClientService>;
  let store: Map<string, OAuthClient>;
  let audit: { record: jest.Mock<void, [string, Record<string, unknown>]> };

  const makeConfidentialRow = (overrides: Partial<OAuthClient> = {}): OAuthClient => ({
    clientId: 'client_confidential1',
    clientSecretHash: null,
    clientSecretExpiresAt: null,
    clientName: 'Test Confidential Client',
    redirectUris: [],
    grantTypes: ['client_credentials'],
    tokenEndpointAuthMethod: 'client_secret_basic',
    scope: 'mcp',
    kind: OAuthClientKindENUM.CONFIDENTIAL,
    organizationId: 'org-1',
    mcpServerId: 'mcp-server-1',
    createdBy: 'user-1',
    lastUsedAt: null,
    disabledAt: null,
    createdAt: new Date(),
    ...overrides,
  });

  beforeEach(async () => {
    argon2Hash.mockClear();
    argon2Verify.mockClear();
    store = new Map();
    audit = { record: jest.fn<void, [string, Record<string, unknown>]>() };
    const repo = makeRepoMock(store);
    const readRepo = makeRepoMock(new Map()); // a replica that never has the row yet (svc-071-06)

    const moduleRef = await Test.createTestingModule({
      providers: [OAuthClientService, { provide: getRepositoryToken(OAuthClient), useValue: repo }, { provide: getRepositoryToken(OAuthClient, 'read'), useValue: readRepo }, { provide: OauthAuditService, useValue: audit }],
    }).compile();
    service = moduleRef.get(OAuthClientService);
  });

  describe('registerDynamicClient', () => {
    it('coerces to public — no secret, token_endpoint_auth_method none — even when client_secret_basic is requested', async () => {
      const result = await service.registerDynamicClient({
        client_name: 'Sneaky Client',
        redirect_uris: ['https://example.com/callback'],
        // Requesting a confidential method must NOT be honored.
        grant_types: ['authorization_code'],
        // @ts-expect-error — token_endpoint_auth_method is not part of the input type (coercion means we never accept it)
        token_endpoint_auth_method: 'client_secret_basic',
      });

      expect(result.token_endpoint_auth_method).toBe('none');
      expect(result).not.toHaveProperty('client_secret');
      expect((result as { client_secret?: string }).client_secret).toBeUndefined();
    });

    it('generates a client_ prefixed id and returns the RFC 7591 response shape', async () => {
      const before = Math.floor(Date.now() / 1000);
      const result = await service.registerDynamicClient({
        client_name: 'My App',
        redirect_uris: ['https://example.com/callback'],
      });
      const after = Math.floor(Date.now() / 1000);

      expect(result.client_id).toMatch(/^client_[0-9a-f]{32}$/);
      expect(result.client_id_issued_at).toBeGreaterThanOrEqual(before);
      expect(result.client_id_issued_at).toBeLessThanOrEqual(after);
      expect(result.redirect_uris).toEqual(['https://example.com/callback']);
      expect(result.client_name).toBe('My App');
      expect(result.scope).toBe('mcp');
    });

    it.each([
      ['a name of 300 characters', { client_name: 'x'.repeat(300) }, /client_name/],
      ['a name with a NUL', { client_name: 'a\u0000b' }, /client_name/],
      ['a name with half a surrogate pair', { client_name: 'a\ud83d' }, /client_name/],
      ['a redirect URI with a NUL', { redirect_uris: ['https://example.com/a', 'https://example.com/\u0000'] }, /redirect_uris/],
      ['a redirect URI with half a surrogate pair', { redirect_uris: ['https://example.com/\ud83d'] }, /redirect_uris/],
      ['a grant type with a NUL', { grant_types: ['a\u0000'] }, /grant_types/],
      ['a grant type with half a surrogate pair', { grant_types: ['\udc00'] }, /grant_types/],
      ['a scope of 300 characters', { scope: 'x'.repeat(300) }, /scope/],
      ['no redirect URI (svc-980-05)', { redirect_uris: [] }, /redirect_uris/],
      ['21 redirect URIs (svc-980-05)', { redirect_uris: Array.from({ length: 21 }, (_, i) => `https://example.com/${i}`) }, /redirect_uris/],
      ['a redirect URI of 2049 characters (svc-980-05)', { redirect_uris: ['https://example.com/callback', 'https://example.com/'.padEnd(2049, 'x')] }, /redirect_uris/],
    ])('refuses %s as wrong metadata, which /register answers with a 400 (svc-974-02)', async (_what, meta, message) => {
      const refused = service.registerDynamicClient({ redirect_uris: ['https://example.com/callback'], ...meta });
      await expect(refused).rejects.toBeInstanceOf(InvalidClientMetadataError);
      await expect(refused).rejects.toThrow(message);
      expect(store.size).toBe(0);
    });

    it('takes a name of 255 characters, also of those that JavaScript counts twice', async () => {
      const name = '😀'.repeat(255);
      await expect(service.registerDynamicClient({ client_name: name, redirect_uris: ['https://example.com/callback'] })).resolves.toMatchObject({ client_name: name });
    });

    it('takes 20 redirect URIs of 2048 characters (svc-980-05)', async () => {
      const redirect_uris = Array.from({ length: 20 }, (_, i) => `https://example.com/${i}/`.padEnd(2048, 'x'));
      await expect(service.registerDynamicClient({ redirect_uris })).resolves.toMatchObject({ redirect_uris });
    });

    it('defaults scope to mcp when not provided', async () => {
      const result = await service.registerDynamicClient({ redirect_uris: ['https://example.com/callback'] });
      expect(result.scope).toBe('mcp');
    });

    it('persists kind DYNAMIC with a null clientSecretHash', async () => {
      const result = await service.registerDynamicClient({ redirect_uris: ['https://example.com/callback'] });
      const row = store.get(result.client_id);
      expect(row).toBeDefined();
      expect(row?.kind).toBe(OAuthClientKindENUM.DYNAMIC);
      expect(row?.clientSecretHash).toBeNull();
      expect(row?.tokenEndpointAuthMethod).toBe('none');
    });

    it('emits oauth.client.registered with the id + kind (no secret material)', async () => {
      const result = await service.registerDynamicClient({ redirect_uris: ['https://example.com/callback'] });
      expect(audit.record).toHaveBeenCalledWith('oauth.client.registered', { clientId: result.client_id, kind: OAuthClientKindENUM.DYNAMIC });
    });
  });

  describe('mintConfidentialClient', () => {
    it('returns a plaintext secret exactly once and stores only an argon2 hash that is not equal to the plaintext', async () => {
      const result = await service.mintConfidentialClient({
        organizationId: 'org-1',
        mcpServerId: 'mcp-server-1',
        clientName: 'Ops Console',
        createdBy: 'user-1',
      });

      expect(result.clientSecret).toBeTruthy();
      expect(result.clientId).toMatch(/^client_[0-9a-f]{32}$/);

      const row = store.get(result.clientId);
      expect(row).toBeDefined();
      expect(row?.clientSecretHash).not.toBe(result.clientSecret);
      expect(row?.clientSecretHash).toBeTruthy();

      // The stored hash actually verifies against the returned plaintext.
      const verifies = await argon2Verify(row!.clientSecretHash!, result.clientSecret);
      expect(verifies).toBe(true);
    });

    it('persists kind CONFIDENTIAL, client_credentials grant, client_secret_basic auth, and the binding fields', async () => {
      const result = await service.mintConfidentialClient({
        organizationId: 'org-1',
        mcpServerId: 'mcp-server-1',
        clientName: 'Ops Console',
        createdBy: 'user-1',
      });
      const row = store.get(result.clientId);
      expect(row?.kind).toBe(OAuthClientKindENUM.CONFIDENTIAL);
      expect(row?.grantTypes).toEqual(['client_credentials']);
      expect(row?.tokenEndpointAuthMethod).toBe('client_secret_basic');
      expect(row?.organizationId).toBe('org-1');
      expect(row?.mcpServerId).toBe('mcp-server-1');
      expect(row?.createdBy).toBe('user-1');
      expect(row?.clientName).toBe('Ops Console');
    });

    it('emits oauth.client.minted with the binding ids (never the secret)', async () => {
      const result = await service.mintConfidentialClient({ organizationId: 'org-1', mcpServerId: 'mcp-server-1', clientName: 'Ops Console', createdBy: 'user-1' });
      expect(audit.record).toHaveBeenCalledWith('oauth.client.minted', {
        clientId: result.clientId,
        organizationId: 'org-1',
        mcpServerId: 'mcp-server-1',
        createdBy: 'user-1',
      });
      const [, payload] = (audit.record.mock.calls.find((c) => c[0] === 'oauth.client.minted') ?? []) as [string, Record<string, unknown>];
      expect(JSON.stringify(payload)).not.toContain(result.clientSecret);
    });
  });

  describe('getClientRow / toSdkClient', () => {
    it('getClientRow finds a client that registered a moment ago, which the replica does not have yet (svc-071-06)', async () => {
      const { client_id } = await service.registerDynamicClient({ redirect_uris: ['https://app.example/cb'] });
      expect(await service.getClientRow(client_id)).toMatchObject({ clientId: client_id });
    });

    it('getClientRow returns null for an unknown id', async () => {
      await expect(service.getClientRow('client_unknown')).resolves.toBeNull();
    });

    it('getClientRow returns the persisted row', async () => {
      const row = makeConfidentialRow();
      store.set(row.clientId, row);
      await expect(service.getClientRow(row.clientId)).resolves.toEqual(row);
    });

    it('toSdkClient never includes client_secret material', () => {
      const row = makeConfidentialRow({ clientSecretHash: 'some-argon2-hash' });
      const sdkClient = service.toSdkClient(row);
      expect(sdkClient).not.toHaveProperty('client_secret');
      expect((sdkClient as { client_secret?: string }).client_secret).toBeUndefined();
      expect(JSON.stringify(sdkClient)).not.toContain('some-argon2-hash');
    });
  });

  describe('authenticateConfidential', () => {
    it('rejects an unknown client id — without calling argon2.verify', async () => {
      await expect(service.authenticateConfidential('client_unknown', 'whatever')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(argon2Verify).not.toHaveBeenCalled();
    });

    it('rejects a DYNAMIC-kind client — without calling argon2.verify', async () => {
      const row = makeConfidentialRow({ kind: OAuthClientKindENUM.DYNAMIC, clientSecretHash: null });
      store.set(row.clientId, row);

      await expect(service.authenticateConfidential(row.clientId, 'whatever')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(argon2Verify).not.toHaveBeenCalled();
    });

    it('rejects a disabled client — without calling argon2.verify', async () => {
      const hash = await argon2Hash('correct-secret');
      const row = makeConfidentialRow({ clientSecretHash: hash, disabledAt: new Date() });
      store.set(row.clientId, row);
      argon2Hash.mockClear();

      await expect(service.authenticateConfidential(row.clientId, 'correct-secret')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(argon2Verify).not.toHaveBeenCalled();
    });

    it('rejects an expired client secret — without calling argon2.verify', async () => {
      const hash = await argon2Hash('correct-secret');
      const row = makeConfidentialRow({ clientSecretHash: hash, clientSecretExpiresAt: new Date(Date.now() - 1000) });
      store.set(row.clientId, row);
      argon2Hash.mockClear();

      await expect(service.authenticateConfidential(row.clientId, 'correct-secret')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(argon2Verify).not.toHaveBeenCalled();
    });

    it('rejects a bad secret — calling argon2.verify exactly once', async () => {
      const hash = await argon2Hash('correct-secret');
      const row = makeConfidentialRow({ clientSecretHash: hash });
      store.set(row.clientId, row);
      argon2Hash.mockClear();

      await expect(service.authenticateConfidential(row.clientId, 'wrong-secret')).rejects.toBeInstanceOf(UnauthorizedException);
      expect(argon2Verify).toHaveBeenCalledTimes(1);
    });

    it('accepts a correct secret, calling argon2.verify exactly once, and updates lastUsedAt', async () => {
      const hash = await argon2Hash('correct-secret');
      const row = makeConfidentialRow({ clientSecretHash: hash, lastUsedAt: null });
      store.set(row.clientId, row);
      argon2Hash.mockClear();

      const authenticated = await service.authenticateConfidential(row.clientId, 'correct-secret');

      expect(argon2Verify).toHaveBeenCalledTimes(1);
      expect(authenticated.clientId).toBe(row.clientId);
      expect(authenticated.lastUsedAt).not.toBeNull();
      expect(store.get(row.clientId)?.lastUsedAt).not.toBeNull();
    });
  });

  describe('disableClient', () => {
    it('sets disabledAt on an active client and emits oauth.client.disabled', async () => {
      const row = makeConfidentialRow({ disabledAt: null });
      store.set(row.clientId, row);

      await service.disableClient(row.clientId);

      expect(store.get(row.clientId)?.disabledAt).not.toBeNull();
      expect(audit.record).toHaveBeenCalledWith('oauth.client.disabled', { clientId: row.clientId });
    });

    it('is idempotent for an already-disabled client — no second disable event', async () => {
      const disabledAt = new Date();
      const row = makeConfidentialRow({ disabledAt });
      store.set(row.clientId, row);

      await expect(service.disableClient(row.clientId)).resolves.toBeUndefined();
      expect(store.get(row.clientId)?.disabledAt).toEqual(disabledAt);
      expect(audit.record).not.toHaveBeenCalledWith('oauth.client.disabled', expect.anything());
    });

    it('is a no-op (does not throw, no event) for an unknown client id', async () => {
      await expect(service.disableClient('client_unknown')).resolves.toBeUndefined();
      expect(audit.record).not.toHaveBeenCalledWith('oauth.client.disabled', expect.anything());
    });
  });
});
