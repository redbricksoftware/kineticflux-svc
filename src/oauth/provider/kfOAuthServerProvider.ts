// svc/src/oauth/provider/kfOAuthServerProvider.ts
import { Injectable } from '@nestjs/common';
import type { Response } from 'express';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidGrantError, InvalidScopeError, InvalidTargetError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js';
import { PermissionENUM } from '@kineticflux/shared-dto';
import type { OAuthRefreshToken } from '@kineticflux/shared-dto/oauth/oauthRefreshToken.entity';
import { evaluateUserPermissions } from '../../auth/services/permission-evaluator.js';
import { MCP_SCOPE, getWebBaseUrl, parseCanonicalServerUrl } from '../oauth.config.js';
import { OAuthClientService } from '../services/oauthClient.service.js';
import { OAuthAuthorizationService } from '../services/oauthAuthorization.service.js';
import { OAuthTokenService } from '../services/oauthToken.service.js';
import { OauthAuditService } from '../services/oauthAudit.service.js';
import { OAUTH_EVENTS } from '../events/oauth.events.js';
import { UserService } from '../../auth/services/user.service.js';
import { KfOAuthClientsStore } from './kfOAuthClientsStore.js';

const TOKEN_TYPE = 'bearer';

/**
 * Machine-readable refusal reason for a TOKEN_REFUSED audit event — the OAuth
 * `errorCode` (e.g. `invalid_grant`), never an error message (which could echo
 * request input). Falls back to the error name, then a generic `error`.
 */
function refusalReason(err: unknown): string {
  const e = err as { errorCode?: unknown; name?: unknown } | null;
  if (e && typeof e.errorCode === 'string') return e.errorCode;
  if (e && typeof e.name === 'string') return e.name;
  return 'error';
}

/** What identifies a consent; an authorization code and a refresh token both carry it. */
type ConsentKey = Pick<OAuthRefreshToken, 'userId' | 'clientId' | 'mcpServerId' | 'organizationId'>;

/**
 * SDK bridge (spec C task 8): implements the MCP SDK's `OAuthServerProvider`
 * over the Nest OAuth services (tasks 5-7). The `mcpAuthRouter` (task 9) drives
 * the entire OAuth 2.1 dance — /authorize, /token (both grants), /revoke,
 * bearer verification — through the methods here, so this class is where the
 * SDK's transport-layer contract meets our persistence + policy layer.
 *
 * Subject/audience shape: interactive grants issue USER tokens
 * (`sub: user:<id>`) stamped with the user's current `tokenVersion`; the
 * resource-side guard (task 11) re-checks that version so a password change
 * kills outstanding access tokens.
 */
@Injectable()
export class KfOAuthServerProvider implements OAuthServerProvider {
  constructor(
    private readonly store: KfOAuthClientsStore,
    private readonly clients: OAuthClientService,
    private readonly authorization: OAuthAuthorizationService,
    private readonly tokens: OAuthTokenService,
    private readonly users: UserService,
    private readonly audit: OauthAuditService,
  ) {}

  get clientsStore(): KfOAuthClientsStore {
    return this.store;
  }

  /**
   * Begins the interactive authorization_code grant. `resource` (RFC 8707) is
   * REQUIRED — a virtual MCP server audience must be pinned into the eventual
   * token, so a missing `resource` is `invalid_target` (spec C §7.2). Opens a
   * pending-authorization ticket (client/PKCE/redirect validation lives in
   * `createPendingAuthorization`) then 302-redirects the user-agent to the web
   * consent page carrying the raw ticket. The SDK has already resolved+validated
   * `client` via `clientsStore.getClient`; we re-read the entity row here because
   * `createPendingAuthorization` needs our persisted shape (camelCase columns),
   * not the SDK's snake_case projection.
   */
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!params.resource) {
      throw new InvalidTargetError('resource parameter is required (RFC 8707)');
    }

    // The consent page must show what the token will open, so nothing is left unsaid or made up.
    const unknown = params.scopes?.filter((scope) => scope !== MCP_SCOPE) ?? [];
    if (unknown.length > 0) {
      throw new InvalidScopeError(`unknown scope: ${unknown.join(' ')}. The only one is ${MCP_SCOPE}.`);
    }

    const row = await this.clients.getClientRow(client.client_id);
    if (!row) {
      // The SDK resolved this client moments ago; a miss here means it was
      // deleted mid-flight. Fail closed rather than open a dangling ticket.
      throw new InvalidGrantError('unknown client');
    }

    const rawTicket = await this.authorization.createPendingAuthorization(row, {
      codeChallenge: params.codeChallenge,
      redirectUri: params.redirectUri,
      scopes: [MCP_SCOPE],
      state: params.state,
      resource: params.resource.href,
    });

    res.redirect(302, `${getWebBaseUrl()}/oauth/consent?ticket=${encodeURIComponent(rawTicket)}`);
  }

  /**
   * Returns the PKCE `code_challenge` recorded when this authorization began.
   * The SDK's token handler calls this to verify the `code_verifier` BEFORE
   * `exchangeAuthorizationCode`, so a failed PKCE check never burns the code.
   */
  challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.authorization.challengeForCode(authorizationCode, client.client_id);
  }

  /**
   * Exchanges an authorization code for a token pair. `consumeCode` is
   * single-use (atomic DELETE … RETURNING), and additionally enforces the
   * `redirect_uri`/`resource` binding. PKCE is NOT re-verified here — the SDK
   * token handler already did that via `challengeForAuthorizationCode`.
   */
  async exchangeAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string, _codeVerifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    try {
      const row = await this.authorization.consumeCode(authorizationCode, client.client_id, redirectUri, resource?.href);

      const parsed = parseCanonicalServerUrl(row.resource);
      if (!parsed) {
        // Defensive: every code row stores a canonical server URL as its resource.
        throw new InvalidGrantError('authorization code resource is not a canonical MCP server URL');
      }
      const { slug } = parsed;

      const user = await this.users.findActiveById(row.userId);
      if (!user) {
        throw new InvalidGrantError('user is no longer active');
      }

      await this.requireFlowExecute(row.userId, row.organizationId);

      const consentGrantId = await this.requireConsent(row);

      const { accessToken, expiresIn } = await this.tokens.mintAccessToken({
        sub: `user:${row.userId}`,
        clientId: client.client_id,
        organizationId: row.organizationId,
        mcpServerId: row.mcpServerId,
        slug,
        scope: row.scopes.join(' '),
        tokenVersion: user.tokenVersion,
        consentGrantId,
      });

      const refreshToken = await this.tokens.mintRefreshToken({
        clientId: client.client_id,
        userId: row.userId,
        organizationId: row.organizationId,
        mcpServerId: row.mcpServerId,
        scopes: row.scopes,
        resource: row.resource,
      });
      await this.confirmConsent(row, consentGrantId, refreshToken);

      this.audit.record(OAUTH_EVENTS.TOKEN_ISSUED, {
        clientId: client.client_id,
        subKind: 'user',
        organizationId: row.organizationId,
        mcpServerId: row.mcpServerId,
        grantType: 'authorization_code',
      });

      return {
        access_token: accessToken,
        token_type: TOKEN_TYPE,
        expires_in: expiresIn,
        refresh_token: refreshToken,
        scope: row.scopes.join(' '),
      };
    } catch (err) {
      this.audit.record(OAUTH_EVENTS.TOKEN_REFUSED, { clientId: client.client_id, grantType: 'authorization_code', reason: refusalReason(err) });
      throw err;
    }
  }

  /**
   * Rotates a refresh token and re-issues an access token.
   *
   * VALIDATE-BEFORE-CONSUME: we `peekRefreshRow` (non-consuming) FIRST and run
   * the liveness gates that can revoke a grant between rotations against the
   * peeked row:
   *  - the user still exists/active (gone → treat as revoked → InvalidGrant);
   *  - the consent grant is still unrevoked (revoked → InvalidGrant — the
   *    interactive kill switch);
   *  - the requested `resource`, if supplied, matches the token's bound server.
   * Only once those pass do we call `rotateRefreshToken` (the single-use atomic
   * CAS). This ordering matters: if we rotated first and THEN a check failed (or
   * hit a transient error), the old token would already be burned; the client's
   * retry would present an already-rotated token, trip reuse detection, and fire
   * a FALSE stolen-token alarm + revoke the whole chain on a benign transient.
   *
   * A peek-MISS (already-rotated / expired / absent) deliberately SKIPS the
   * checks and still routes through `rotateRefreshToken`, so genuine
   * refresh-token-REUSE detection + chain revocation is preserved for a real
   * stolen/replayed token.
   *
   * The new access token is stamped with the user's CURRENT `tokenVersion`.
   *
   * DESIGN NOTE (intentional): the refresh row carries no `tokenVersion`
   * baseline, so we do NOT kill the refresh chain on a password change here.
   * This is standard OAuth — a refresh token survives a password change. Access
   * tokens are the short-lived credential the resource guard (task 11) rejects
   * once the stamped `tokenVersion` goes stale; consent-revoke
   * (`consentInForce`) is the durable kill switch for the whole chain. This
   * is deliberate, not a forgotten check; do NOT add a schema column to "fix" it.
   *
   * The old T6 residual documented here — "a genuine CONCURRENT double-submit can
   * lose the peek→rotate race and still trip reuse detection" — is CLOSED by
   * SVC-SEC-135 in `OAuthTokenService.rotateRefreshToken`, one layer down. The
   * loser of the race is still rejected (single-use is absolute), but it no longer
   * revokes the family or raises a false stolen-token alarm when the winner's
   * successor is still the live head. Nothing to add here: the peek-before-consume
   * above remains the first line of defence, and the grace decision belongs next to
   * the tombstone it inspects.
   *
   * Residual that REMAINS (narrow, deliberate): an attacker replaying a stolen
   * token inside the grace window, before the legitimate client uses the successor,
   * gets an invalid_grant with no alarm. They obtain no token either way — the cost
   * is a missed detection signal for a few seconds, not access.
   */
  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, _scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    try {
      // Validate BEFORE consuming, against a non-consuming peek of the live row.
      const peeked = await this.tokens.peekRefreshRow(refreshToken, client.client_id);
      let user = peeked ? await this.users.findActiveById(peeked.userId) : null;
      let consentGrantId: string | null = null;
      if (peeked) {
        if (!user) {
          throw new InvalidGrantError('user is no longer active');
        }
        await this.requireFlowExecute(peeked.userId, peeked.organizationId);
        consentGrantId = await this.requireConsent(peeked);
        if (resource && resource.href !== peeked.resource) {
          throw new InvalidGrantError('resource does not match the refresh token');
        }
      }

      // Consume: single-use atomic CAS. Reached either after the checks passed, or
      // on a peek-miss (which this call turns into a plain miss / reuse detection).
      const { row, newRaw } = await this.tokens.rotateRefreshToken(refreshToken, client.client_id);
      if (!peeked) {
        await this.requireFlowExecute(row.userId, row.organizationId);
      }
      consentGrantId = consentGrantId ?? (await this.requireConsent(row));
      await this.confirmConsent(row, consentGrantId, newRaw);

      // Reuse the user fetched during the checks; the `?? fetch` covers only the
      // (effectively impossible) peek-null-yet-rotate-success race so minting
      // always has the owner's current tokenVersion.
      user = user ?? (await this.users.findActiveById(row.userId));
      if (!user) {
        throw new InvalidGrantError('user is no longer active');
      }

      const parsed = parseCanonicalServerUrl(peeked?.resource ?? row.resource);
      if (!parsed) {
        throw new InvalidGrantError('refresh token resource is not a canonical MCP server URL');
      }
      const { slug } = parsed;

      const { accessToken, expiresIn } = await this.tokens.mintAccessToken({
        sub: `user:${row.userId}`,
        clientId: client.client_id,
        organizationId: row.organizationId,
        mcpServerId: row.mcpServerId,
        slug,
        scope: row.scopes.join(' '),
        tokenVersion: user.tokenVersion,
        consentGrantId,
      });

      this.audit.record(OAUTH_EVENTS.TOKEN_ISSUED, {
        clientId: client.client_id,
        subKind: 'user',
        organizationId: row.organizationId,
        mcpServerId: row.mcpServerId,
        grantType: 'refresh_token',
      });

      return {
        access_token: accessToken,
        token_type: TOKEN_TYPE,
        expires_in: expiresIn,
        refresh_token: newRaw,
        scope: row.scopes.join(' '),
      };
    } catch (err) {
      this.audit.record(OAUTH_EVENTS.TOKEN_REFUSED, { clientId: client.client_id, grantType: 'refresh_token', reason: refusalReason(err) });
      throw err;
    }
  }

  /** Enforces that the user currently holds FLOW_EXECUTE in the target org (C-7). */
  private async requireFlowExecute(userId: string, organizationId: string): Promise<void> {
    const userPermissions = await this.users.computeUserPermissions(userId);
    if (!evaluateUserPermissions({ sub: userId, userPermissions }, organizationId, { requireAll: [PermissionENUM.FLOW_EXECUTE] })) {
      throw new InvalidGrantError('user lacks FLOW_EXECUTE permission in this organization');
    }
  }

  /** The consent these tokens are issued under. A user who revoked it gets none (svc-071-01). */
  private async requireConsent(row: ConsentKey): Promise<string> {
    const consentGrantId = await this.authorization.consentInForce(row);
    if (!consentGrantId) throw new InvalidGrantError('consent has been revoked');
    return consentGrantId;
  }

  /**
   * Checks the consent once more after the refresh token was stored. A
   * revocation that ran in between deleted the refresh tokens it could see, and
   * this one may have been stored too late for that, so it is taken back here.
   */
  private async confirmConsent(row: ConsentKey, consentGrantId: string, refreshToken: string): Promise<void> {
    if ((await this.authorization.consentInForce(row)) === consentGrantId) return;
    await this.tokens.discardRefreshToken(refreshToken, row.clientId);
    throw new InvalidGrantError('consent has been revoked');
  }

  /**
   * Verifies an access token's signature/expiry/issuer and maps its claims to
   * the SDK `AuthInfo`. Throws (via the token service) on any failure; the SDK
   * bearer middleware turns that into a 401. Audience/user/server checks are
   * NOT done here — the resource-side guard (task 11) owns them.
   */
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const claims = await this.tokens.verifyAccessToken(token);
    return {
      token,
      clientId: claims.client_id,
      scopes: claims.scope ? claims.scope.split(' ') : [],
      expiresAt: claims.exp,
    };
  }

  /**
   * RFC 7009 revocation. Only refresh tokens have a stored row; it is looked
   * up by `sha256(token) + client_id`, so only the presenting client's token
   * family is revoked. Access tokens are stateless → nothing to delete
   * (their sha never matches a refresh row) → an inherent no-op, per RFC 7009.
   */
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await this.tokens.revokeRefreshToken(request.token, client.client_id);
  }
}
