import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { oauthExpiresInSec } from './oauthRefreshToken.service.js';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { reissueOAuthSecretAndUpsertInstance } from './reissueOAuthInstance.util.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';
import { SIGN_IN_ENDS_AT } from '../internal/credentials/signInRefusal.js';

interface LinkedinOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

interface LinkedinUserInfoResponse {
  sub?: string;
  name?: string;
  email?: string;
  [key: string]: unknown;
}

/** 365 days, https://learn.microsoft.com/en-us/linkedin/shared/authentication/programmatic-refresh-tokens */
const REFRESH_TOKEN_SEC = 365 * 24 * 60 * 60;

/**
 * LinkedIn OAuth2 service (confidential server-side flow, no PKCE).
 *
 * Key facts:
 *   - Authorization URL: https://www.linkedin.com/oauth/v2/authorization
 *   - Token URL: https://www.linkedin.com/oauth/v2/accessToken
 *   - Token exchange uses HTTP Basic auth (Authorization: Basic base64(client_id:client_secret))
 *     with form-urlencoded body. LinkedIn accepts both Basic auth and body-based credentials;
 *     we use Basic to match other OAuth services in this codebase.
 *   - After token exchange, call GET https://api.linkedin.com/v2/userinfo (OIDC userinfo).
 *     The `sub` field is the member URN (e.g. `urn:li:person:abc123`); strip the prefix
 *     `urn:li:person:` to get the bare personId.
 *   - Access tokens: ~60-day lifetime for standard sign-in OAuth2. NO refresh token issued
 *     by default. Marketing Developer Platform (MDP) partners receive refresh tokens.
 *     refreshToken is optional in the credential shape.
 *   - personId is persisted on ConnectorInstance.metadata; accessToken (+optional refreshToken)
 *     in SecretRef JSON.
 *   - Single-use state in Redis at kf:oauth:linkedin:state:{nonce}.
 *
 * Default scopes: openid profile email w_member_social
 *   - openid, profile, email: OIDC scopes for /v2/userinfo
 *   - w_member_social: allows creating posts via /rest/posts
 *
 * Env vars required:
 *   LINKEDIN_OAUTH_CLIENT_ID      — OAuth app client ID from LinkedIn Developer Portal
 *   LINKEDIN_OAUTH_CLIENT_SECRET  — OAuth app client secret
 *   LINKEDIN_OAUTH_STATE_SECRET   — HMAC key for signing state tokens
 *   LINKEDIN_OAUTH_REDIRECT_URI   — Registered redirect URI (must match exactly in LinkedIn app)
 *
 * State redis key: `kf:oauth:linkedin:state:<nonce>` (single-use enforcement).
 *
 * svc renews the access token with the refresh token, if LinkedIn gave one (refreshedAccessToken). Otherwise
 * only signing in again helps when it has expired; `signInEndsAt` on the metadata says when.
 */
@Injectable()
export class LinkedinOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'linkedin';
  protected readonly stateSecretEnvVar = 'LINKEDIN_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

  /**
   * Returns true when the deployment has the required LinkedIn OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with LinkedIn" button.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('LINKEDIN_OAUTH_CLIENT_ID') && this.envOr('LINKEDIN_OAUTH_CLIENT_SECRET') && this.envOr('LINKEDIN_OAUTH_STATE_SECRET') && this.envOr('LINKEDIN_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the LinkedIn authorize URL.
   * Default scopes: openid profile email w_member_social.
   */
  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId, connectorInstanceId });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.envOr('LINKEDIN_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('LINKEDIN_OAUTH_REDIRECT_URI')!,
      // Default scopes — hard-coded, NOT accepted from request body (security boundary).
      // openid+profile+email: OIDC for /v2/userinfo; w_member_social: post creation.
      scope: 'openid profile email w_member_social',
      state,
    });
    return `https://www.linkedin.com/oauth/v2/authorization?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by LinkedIn, exchanges the code at
   * https://www.linkedin.com/oauth/v2/accessToken (HTTP Basic client auth),
   * fetches member identity from GET /v2/userinfo, strips the URN prefix to
   * extract personId, then creates a SecretRef + ConnectorInstance.
   *
   * Returns the new instance id so the callback HTML can postMessage it back
   * to the opener.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const tokens = await this.exchangeCode(code);

    if (tokens.error || !tokens.access_token) {
      // Log the full IdP response server-side; never relay error_description to the browser (XC-oauth-F2).
      this.logger.warn('LinkedIn OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'LINKEDIN_OAUTH_EXCHANGE_FAILED',
        message: 'LinkedIn OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    // Fetch member identity from OIDC userinfo endpoint.
    const personId = await this.fetchPersonId(tokens.access_token);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'linkedin' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps LinkedIn at startup.
      throw new BadRequestException({ code: 'LINKEDIN_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying accessToken (+ optional refreshToken).
    // Standard sign-in does not issue refresh tokens; MDP partners may receive one.
    const accessTokenExpiresAt = Date.now() + oauthExpiresInSec('linkedin', tokens.expires_in) * 1000;
    const secretValue: Record<string, unknown> = { accessToken: tokens.access_token, accessTokenExpiresAt };
    if (tokens.refresh_token) {
      secretValue.refreshToken = tokens.refresh_token;
    }
    // Reissue the OAuth SecretRef + repoint the ConnectorInstance in ONE txn so a
    // repoint failure can't strand the instance on the now-inactive old secret
    // (SVC-BUG-244 WS-E follow-up). secretName + instanceName are deterministic per
    // personId (non-sensitive, stored on metadata for the author URN).
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: personId, storedAs: { personId } },
        secretName: `LinkedIn OAuth — ${personId}`,
        secretValue: JSON.stringify(secretValue),
        instanceName: `LinkedIn — ${personId}`,
        authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2,
        metadata: {
          personId,
          grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean),
          hasRefreshToken: Boolean(tokens.refresh_token),
          // Nothing can renew it after that, so the person who signed in should do so again before.
          [SIGN_IN_ENDS_AT]: new Date(tokens.refresh_token ? Date.now() + (tokens.refresh_token_expires_in ?? REFRESH_TOKEN_SEC) * 1000 : accessTokenExpiresAt).toISOString(),
        },
        eventSource: 'linkedin-oauth',
      },
    );

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── LinkedIn API helpers ────────────────────────────────────────────────

  /**
   * Exchange an authorization code for tokens using LinkedIn's token endpoint.
   *
   * LinkedIn accepts both HTTP Basic auth (Authorization: Basic base64(client_id:client_secret))
   * and body-based credentials (client_id + client_secret in the form body). We use HTTP Basic
   * to match the pattern used by other OAuth services (Xero, QuickBooks, Jira) in this codebase.
   * If LinkedIn ever deprecates Basic auth on this endpoint, switch to body params and update
   * this comment.
   */
  private async exchangeCode(code: string): Promise<LinkedinOAuthTokenResponse> {
    const clientId = this.envOr('LINKEDIN_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('LINKEDIN_OAUTH_CLIENT_SECRET')!;
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.envOr('LINKEDIN_OAUTH_REDIRECT_URI')!,
    });

    const resp = await fetchNoRedirect('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicAuth}`,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`LinkedIn /oauth/v2/accessToken returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'LINKEDIN_OAUTH_EXCHANGE_FAILED',
        message: `LinkedIn token endpoint returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as LinkedinOAuthTokenResponse;
  }

  /**
   * Fetch the member's personId from the OIDC userinfo endpoint.
   *
   * The `sub` field in the userinfo response is the LinkedIn member URN, e.g.
   * `urn:li:person:abc123XYZ`. We strip the `urn:li:person:` prefix to extract
   * the bare personId (e.g. `abc123XYZ`). The full URN is reconstructed at
   * runtime as `urn:li:person:${personId}` when making API calls.
   *
   * Fails with LINKEDIN_OAUTH_NO_PERSON_ID if userinfo returns no `sub`.
   */
  private async fetchPersonId(accessToken: string): Promise<string> {
    const resp = await fetchNoRedirect('https://api.linkedin.com/v2/userinfo', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`LinkedIn /v2/userinfo returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'LINKEDIN_OAUTH_USERINFO_FAILED',
        message: `Unable to fetch LinkedIn userinfo: HTTP ${resp.status}`,
      });
    }

    const userinfo = (await resp.json()) as LinkedinUserInfoResponse;
    const sub = userinfo.sub;

    if (!sub || typeof sub !== 'string') {
      throw new BadRequestException({
        code: 'LINKEDIN_OAUTH_NO_PERSON_ID',
        message: 'LinkedIn /v2/userinfo did not return a sub (member URN).',
      });
    }

    // Strip the urn:li:person: prefix to get the bare personId.
    const URN_PREFIX = 'urn:li:person:';
    const personId = sub.startsWith(URN_PREFIX) ? sub.slice(URN_PREFIX.length) : sub;

    if (!personId) {
      throw new BadRequestException({
        code: 'LINKEDIN_OAUTH_NO_PERSON_ID',
        message: `LinkedIn returned an empty personId from sub="${sub}".`,
      });
    }

    return personId;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'LINKEDIN_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured LinkedIn OAuth. Set LINKEDIN_OAUTH_CLIENT_ID, LINKEDIN_OAUTH_CLIENT_SECRET, LINKEDIN_OAUTH_STATE_SECRET, and LINKEDIN_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
