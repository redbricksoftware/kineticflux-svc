// svc/src/oauth/provider/kfOAuthServerProvider.spec.ts
import type { Response } from 'express';
import { InvalidGrantError, InvalidTargetError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull } from '@modelcontextprotocol/sdk/shared/auth.js';
import { OAuthClient } from '@kineticflux/shared-dto/oauth/oauthClient.entity';
import { OAuthClientKindENUM } from '@kineticflux/shared-dto/enums/oauthClient.enum';
import { OAuthAuthorizationCode } from '@kineticflux/shared-dto/oauth/oauthAuthorizationCode.entity';
import { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { PermissionENUM, User } from '@kineticflux/shared-dto';
import { canonicalServerUrl } from '../oauth.config.js';
import type { OAuthClientService } from '../services/oauthClient.service.js';
import type { OAuthAuthorizationService } from '../services/oauthAuthorization.service.js';
import type { OAuthTokenService } from '../services/oauthToken.service.js';
import type { OauthAuditService } from '../services/oauthAudit.service.js';
import type { UserService } from '../../auth/services/user.service.js';
import type { McpOAuthClaims } from '../oauth.types.js';
import { KfOAuthClientsStore } from './kfOAuthClientsStore.js';
import { KfOAuthServerProvider } from './kfOAuthServerProvider.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const SLUG = 'hr-tools';
const SERVER_ID = 'mcp-server-1';
const CLIENT_ID = 'client_abcdef0123456789abcdef0123456789';
const USER_ID = '22222222-2222-2222-2222-222222222222';
const REDIRECT = 'https://inspector.example.com/callback';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const RESOURCE = canonicalServerUrl(ORG, SLUG);
const SCOPES = ['mcp'];

function makeSdkClient(overrides: Partial<OAuthClientInformationFull> = {}): OAuthClientInformationFull {
  return {
    client_id: CLIENT_ID,
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    client_name: 'MCP Inspector',
    scope: 'mcp',
    ...overrides,
  };
}

function makeClientRow(overrides: Partial<OAuthClient> = {}): OAuthClient {
  return {
    clientId: CLIENT_ID,
    clientSecretHash: null,
    clientSecretExpiresAt: null,
    clientName: 'MCP Inspector',
    redirectUris: [REDIRECT],
    grantTypes: ['authorization_code', 'refresh_token'],
    tokenEndpointAuthMethod: 'none',
    scope: 'mcp',
    kind: OAuthClientKindENUM.DYNAMIC,
    organizationId: null,
    mcpServerId: null,
    createdBy: null,
    lastUsedAt: null,
    disabledAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

function makeCodeRow(overrides: Partial<OAuthAuthorizationCode> = {}): OAuthAuthorizationCode {
  return {
    codeSha256: 'code-sha',
    clientId: CLIENT_ID,
    userId: USER_ID,
    organizationId: ORG,
    mcpServerId: SERVER_ID,
    codeChallenge: CHALLENGE,
    redirectUri: REDIRECT,
    scopes: SCOPES,
    resource: RESOURCE,
    expiresAt: new Date(Date.now() + 60_000),
    ...overrides,
  } as OAuthAuthorizationCode;
}

function makeRefreshRow(overrides: Partial<OAuthRefreshToken> = {}): OAuthRefreshToken {
  return {
    tokenSha256: 'refresh-sha',
    clientId: CLIENT_ID,
    userId: USER_ID,
    organizationId: ORG,
    mcpServerId: SERVER_ID,
    scopes: SCOPES,
    resource: RESOURCE,
    expiresAt: new Date(Date.now() + 86_400_000),
    rotatedFromSha256: null,
    ...overrides,
  } as OAuthRefreshToken;
}

function makeUser(tokenVersion = 7): User {
  return { userId: USER_ID, tokenVersion, isAccountActive: true } as User;
}

describe('KfOAuthClientsStore', () => {
  function build() {
    const clients = {
      getClientRow: jest.fn(),
      toSdkClient: jest.fn((row: OAuthClient) => makeSdkClient({ client_id: row.clientId })),
      registerDynamicClient: jest.fn(),
    };
    const store = new KfOAuthClientsStore(clients as unknown as OAuthClientService);
    return { store, clients };
  }

  it('getClient returns the SDK client for an enabled row', async () => {
    const { store, clients } = build();
    const row = makeClientRow();
    clients.getClientRow.mockResolvedValue(row);

    const result = await store.getClient(CLIENT_ID);

    expect(clients.getClientRow).toHaveBeenCalledWith(CLIENT_ID);
    expect(clients.toSdkClient).toHaveBeenCalledWith(row);
    expect(result?.client_id).toBe(CLIENT_ID);
  });

  it('getClient returns undefined for a disabled client', async () => {
    const { store, clients } = build();
    clients.getClientRow.mockResolvedValue(makeClientRow({ disabledAt: new Date() }));

    const result = await store.getClient(CLIENT_ID);

    expect(result).toBeUndefined();
    expect(clients.toSdkClient).not.toHaveBeenCalled();
  });

  it('getClient returns undefined when the row is missing', async () => {
    const { store, clients } = build();
    clients.getClientRow.mockResolvedValue(null);

    expect(await store.getClient('nope')).toBeUndefined();
  });

  it('registerClient delegates to registerDynamicClient with the mapped metadata', async () => {
    const { store, clients } = build();
    const registered = makeSdkClient();
    clients.registerDynamicClient.mockResolvedValue(registered);

    const result = await store.registerClient({
      redirect_uris: [REDIRECT],
      client_name: 'MCP Inspector',
      grant_types: ['authorization_code', 'refresh_token'],
      scope: 'mcp',
      token_endpoint_auth_method: 'none',
    });

    expect(clients.registerDynamicClient).toHaveBeenCalledWith({
      client_name: 'MCP Inspector',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      scope: 'mcp',
    });
    expect(result).toBe(registered);
  });
});

describe('KfOAuthServerProvider', () => {
  function build() {
    const clients = {
      getClientRow: jest.fn().mockResolvedValue(makeClientRow()),
      toSdkClient: jest.fn(),
      registerDynamicClient: jest.fn(),
    };
    const authorization = {
      createPendingAuthorization: jest.fn(),
      challengeForCode: jest.fn(),
      consumeCode: jest.fn(),
      consentInForce: jest.fn().mockResolvedValue('consent-1'),
    };
    const tokens = {
      mintAccessToken: jest.fn().mockResolvedValue({ accessToken: 'ACCESS', expiresIn: 3600 }),
      mintRefreshToken: jest.fn().mockResolvedValue('REFRESH'),
      verifyAccessToken: jest.fn(),
      peekRefreshRow: jest.fn().mockResolvedValue(makeRefreshRow()),
      rotateRefreshToken: jest.fn(),
      discardRefreshToken: jest.fn().mockResolvedValue(undefined),
      revokeRefreshToken: jest.fn().mockResolvedValue(undefined),
    };
    const users = {
      findActiveById: jest.fn().mockResolvedValue(makeUser()),
      computeUserPermissions: jest.fn().mockResolvedValue([{ organizationId: ORG, permissions: [PermissionENUM.FLOW_EXECUTE] }]),
    };
    const audit = { record: jest.fn() };
    const store = new KfOAuthClientsStore(clients as unknown as OAuthClientService);
    const provider = new KfOAuthServerProvider(
      store,
      clients as unknown as OAuthClientService,
      authorization as unknown as OAuthAuthorizationService,
      tokens as unknown as OAuthTokenService,
      users as unknown as UserService,
      audit as unknown as OauthAuditService,
    );
    return { provider, store, clients, authorization, tokens, users, audit };
  }

  function makeRes() {
    return { redirect: jest.fn<void, [number, string]>() } as unknown as Response & { redirect: jest.Mock<void, [number, string]> };
  }

  it('clientsStore returns the injected store', () => {
    const { provider, store } = build();
    expect(provider.clientsStore).toBe(store);
  });

  describe('authorize', () => {
    it('creates the pending authorization and 302-redirects to the consent page with the ticket', async () => {
      const { provider, authorization } = build();
      authorization.createPendingAuthorization.mockResolvedValue('raw ticket/with+chars');
      const res = makeRes();

      await provider.authorize(makeSdkClient(), { codeChallenge: CHALLENGE, redirectUri: REDIRECT, scopes: SCOPES, state: 'xyz', resource: new URL(RESOURCE) }, res);

      expect(authorization.createPendingAuthorization).toHaveBeenCalledWith(makeClientRow(), {
        codeChallenge: CHALLENGE,
        redirectUri: REDIRECT,
        scopes: SCOPES,
        state: 'xyz',
        resource: RESOURCE,
      });
      expect(res.redirect).toHaveBeenCalledTimes(1);
      const [status, url] = res.redirect.mock.calls[0];
      expect(status).toBe(302);
      expect(url).toContain('/oauth/consent?ticket=');
      // ticket is URL-encoded in the redirect
      expect(url).toContain(encodeURIComponent('raw ticket/with+chars'));
    });

    it('throws InvalidTargetError when params.resource is missing', async () => {
      const { provider, authorization } = build();
      const res = makeRes();

      await expect(provider.authorize(makeSdkClient(), { codeChallenge: CHALLENGE, redirectUri: REDIRECT, scopes: SCOPES }, res)).rejects.toBeInstanceOf(InvalidTargetError);
      expect(authorization.createPendingAuthorization).not.toHaveBeenCalled();
      expect(res.redirect).not.toHaveBeenCalled();
    });

    it.each([undefined, [], ['mcp', 'mcp']])('asks the user for mcp when the client asks for %j (svc-070-01)', async (scopes) => {
      const { provider, authorization } = build();
      authorization.createPendingAuthorization.mockResolvedValue('t');

      await provider.authorize(makeSdkClient(), { codeChallenge: CHALLENGE, redirectUri: REDIRECT, scopes, resource: new URL(RESOURCE) }, makeRes());

      expect(authorization.createPendingAuthorization).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scopes: ['mcp'] }));
    });

    it('refuses a scope that does not exist with invalid_scope (svc-070-01)', async () => {
      const { provider, authorization } = build();
      const asked = provider.authorize(makeSdkClient(), { codeChallenge: CHALLENGE, redirectUri: REDIRECT, scopes: ['mcp', 'admin'], resource: new URL(RESOURCE) }, makeRes());
      await expect(asked).rejects.toMatchObject({ errorCode: 'invalid_scope' });
      expect(authorization.createPendingAuthorization).not.toHaveBeenCalled();
    });
  });

  describe('challengeForAuthorizationCode', () => {
    it('delegates to challengeForCode with the presenting client id', async () => {
      const { provider, authorization } = build();
      authorization.challengeForCode.mockResolvedValue(CHALLENGE);

      const result = await provider.challengeForAuthorizationCode(makeSdkClient(), 'the-code');

      expect(authorization.challengeForCode).toHaveBeenCalledWith('the-code', CLIENT_ID);
      expect(result).toBe(CHALLENGE);
    });
  });

  describe('exchangeAuthorizationCode', () => {
    it('consumes the code once, mints access+refresh, and returns the OAuthTokens shape', async () => {
      const { provider, authorization, tokens, users, audit } = build();
      authorization.consumeCode.mockResolvedValue(makeCodeRow());

      const result = await provider.exchangeAuthorizationCode(makeSdkClient(), 'the-code', 'verifier', REDIRECT, new URL(RESOURCE));

      expect(authorization.consumeCode).toHaveBeenCalledTimes(1);
      expect(authorization.consumeCode).toHaveBeenCalledWith('the-code', CLIENT_ID, REDIRECT, RESOURCE);
      expect(users.findActiveById).toHaveBeenCalledWith(USER_ID);
      expect(tokens.mintAccessToken).toHaveBeenCalledWith({
        sub: `user:${USER_ID}`,
        clientId: CLIENT_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        slug: SLUG,
        scope: 'mcp',
        tokenVersion: 7,
        consentGrantId: 'consent-1',
      });
      expect(tokens.mintRefreshToken).toHaveBeenCalledWith({
        clientId: CLIENT_ID,
        userId: USER_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        scopes: SCOPES,
        resource: RESOURCE,
      });
      expect(result).toEqual({
        access_token: 'ACCESS',
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: 'REFRESH',
        scope: 'mcp',
      });

      // audit: TOKEN_ISSUED with grant + subject descriptors (no token material)
      expect(audit.record).toHaveBeenCalledWith('oauth.token.issued', {
        clientId: CLIENT_ID,
        subKind: 'user',
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        grantType: 'authorization_code',
      });
    });

    it('throws InvalidGrantError when the code-row user lacks FLOW_EXECUTE (C-7)', async () => {
      const { provider, authorization, users, tokens } = build();
      authorization.consumeCode.mockResolvedValue(makeCodeRow());
      users.computeUserPermissions.mockResolvedValue([{ organizationId: ORG, permissions: [PermissionENUM.FLOW_READ] }]);

      await expect(provider.exchangeAuthorizationCode(makeSdkClient(), 'the-code', undefined, REDIRECT, new URL(RESOURCE))).rejects.toBeInstanceOf(InvalidGrantError);
      expect(tokens.mintAccessToken).not.toHaveBeenCalled();
      expect(tokens.mintRefreshToken).not.toHaveBeenCalled();
    });

    it('throws InvalidGrantError when the code-row user no longer exists, and records TOKEN_REFUSED', async () => {
      const { provider, authorization, users, tokens, audit } = build();
      authorization.consumeCode.mockResolvedValue(makeCodeRow());
      users.findActiveById.mockResolvedValue(null);

      await expect(provider.exchangeAuthorizationCode(makeSdkClient(), 'the-code', undefined, REDIRECT, new URL(RESOURCE))).rejects.toBeInstanceOf(InvalidGrantError);
      expect(tokens.mintAccessToken).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith('oauth.token.refused', { clientId: CLIENT_ID, grantType: 'authorization_code', reason: 'invalid_grant' });
      expect(audit.record).not.toHaveBeenCalledWith('oauth.token.issued', expect.anything());
    });
  });

  describe('exchangeRefreshToken', () => {
    it('peeks, validates, THEN rotates, and returns a new access+refresh pair', async () => {
      const { provider, tokens, authorization, users, audit } = build();
      tokens.peekRefreshRow.mockResolvedValue(makeRefreshRow());
      tokens.rotateRefreshToken.mockResolvedValue({ row: makeRefreshRow(), newRaw: 'REFRESH2' });
      tokens.mintAccessToken.mockResolvedValue({ accessToken: 'ACCESS2', expiresIn: 3600 });

      const result = await provider.exchangeRefreshToken(makeSdkClient(), 'old-refresh', undefined, new URL(RESOURCE));

      expect(tokens.peekRefreshRow).toHaveBeenCalledWith('old-refresh', CLIENT_ID);
      expect(users.findActiveById).toHaveBeenCalledWith(USER_ID);
      expect(authorization.consentInForce).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID, clientId: CLIENT_ID, mcpServerId: SERVER_ID }));
      expect(tokens.rotateRefreshToken).toHaveBeenCalledWith('old-refresh', CLIENT_ID);
      expect(tokens.mintAccessToken).toHaveBeenCalledWith(expect.objectContaining({ sub: `user:${USER_ID}`, slug: SLUG, tokenVersion: 7, scope: 'mcp' }));
      expect(result).toEqual({
        access_token: 'ACCESS2',
        token_type: 'bearer',
        expires_in: 3600,
        refresh_token: 'REFRESH2',
        scope: 'mcp',
      });

      // audit: TOKEN_ISSUED for the refresh_token grant
      expect(audit.record).toHaveBeenCalledWith('oauth.token.issued', {
        clientId: CLIENT_ID,
        subKind: 'user',
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        grantType: 'refresh_token',
      });
    });

    it('throws InvalidGrantError when consent has been revoked — WITHOUT consuming the token (no rotate), and records TOKEN_REFUSED', async () => {
      const { provider, tokens, authorization, audit } = build();
      tokens.peekRefreshRow.mockResolvedValue(makeRefreshRow());
      authorization.consentInForce.mockResolvedValue(null);

      await expect(provider.exchangeRefreshToken(makeSdkClient(), 'old-refresh')).rejects.toBeInstanceOf(InvalidGrantError);
      expect(tokens.rotateRefreshToken).not.toHaveBeenCalled();
      expect(tokens.mintAccessToken).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith('oauth.token.refused', { clientId: CLIENT_ID, grantType: 'refresh_token', reason: 'invalid_grant' });
      expect(audit.record).not.toHaveBeenCalledWith('oauth.token.issued', expect.anything());
    });

    it('throws InvalidGrantError when the user lacks FLOW_EXECUTE — WITHOUT rotating the refresh token (C-7)', async () => {
      const { provider, tokens, users } = build();
      tokens.peekRefreshRow.mockResolvedValue(makeRefreshRow());
      users.computeUserPermissions.mockResolvedValue([{ organizationId: ORG, permissions: [] }]);

      await expect(provider.exchangeRefreshToken(makeSdkClient(), 'old-refresh')).rejects.toBeInstanceOf(InvalidGrantError);
      expect(tokens.rotateRefreshToken).not.toHaveBeenCalled();
      expect(tokens.mintAccessToken).not.toHaveBeenCalled();
    });

    it('throws InvalidGrantError when the user no longer exists (treated as revoked) — no rotate', async () => {
      const { provider, tokens, users } = build();
      tokens.peekRefreshRow.mockResolvedValue(makeRefreshRow());
      users.findActiveById.mockResolvedValue(null);

      await expect(provider.exchangeRefreshToken(makeSdkClient(), 'old-refresh')).rejects.toBeInstanceOf(InvalidGrantError);
      expect(tokens.rotateRefreshToken).not.toHaveBeenCalled();
      expect(tokens.mintAccessToken).not.toHaveBeenCalled();
    });

    it('throws InvalidGrantError when the requested resource does not match — no rotate (token not burned)', async () => {
      const { provider, tokens } = build();
      tokens.peekRefreshRow.mockResolvedValue(makeRefreshRow());

      await expect(provider.exchangeRefreshToken(makeSdkClient(), 'old-refresh', undefined, new URL('http://localhost:3000/organizations/other/mcp/x'))).rejects.toBeInstanceOf(InvalidGrantError);
      expect(tokens.rotateRefreshToken).not.toHaveBeenCalled();
      expect(tokens.mintAccessToken).not.toHaveBeenCalled();
    });

    it('a peek-miss (already-rotated/absent token) still routes through rotateRefreshToken so reuse detection is preserved', async () => {
      const { provider, tokens, authorization, users } = build();
      tokens.peekRefreshRow.mockResolvedValue(null);
      tokens.rotateRefreshToken.mockRejectedValue(new InvalidGrantError('refresh token reuse detected'));

      await expect(provider.exchangeRefreshToken(makeSdkClient(), 'stale-refresh')).rejects.toBeInstanceOf(InvalidGrantError);
      // peek returned null → the pre-rotate checks are skipped and rotate still runs.
      expect(tokens.rotateRefreshToken).toHaveBeenCalledWith('stale-refresh', CLIENT_ID);
      expect(authorization.consentInForce).not.toHaveBeenCalled();
      expect(users.findActiveById).not.toHaveBeenCalled();
      expect(tokens.mintAccessToken).not.toHaveBeenCalled();
    });
  });

  describe('verifyAccessToken', () => {
    it('maps verified claims to the SDK AuthInfo shape', async () => {
      const { provider, tokens } = build();
      const claims: McpOAuthClaims = {
        iss: 'http://localhost:3000',
        aud: RESOURCE,
        sub: `user:${USER_ID}`,
        client_id: CLIENT_ID,
        organizationId: ORG,
        mcpServerId: SERVER_ID,
        scope: 'mcp admin',
        jti: 'jti-1',
        iat: 1000,
        exp: 4600,
      };
      tokens.verifyAccessToken.mockResolvedValue(claims);

      const info = await provider.verifyAccessToken('the-token');

      expect(tokens.verifyAccessToken).toHaveBeenCalledWith('the-token');
      expect(info).toEqual({ token: 'the-token', clientId: CLIENT_ID, scopes: ['mcp', 'admin'], expiresAt: 4600 });
    });
  });

  describe('revokeToken', () => {
    it('deletes only the refresh-token row (access tokens are a no-op)', async () => {
      const { provider, tokens } = build();

      await provider.revokeToken(makeSdkClient(), { token: 'some-token' });

      expect(tokens.revokeRefreshToken).toHaveBeenCalledTimes(1);
      expect(tokens.revokeRefreshToken).toHaveBeenCalledWith('some-token', CLIENT_ID);
    });
  });
});
