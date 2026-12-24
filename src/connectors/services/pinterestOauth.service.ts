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

interface PinterestOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

interface PinterestUserAccountResponse {
  id?: string;
  username?: string;
  account_type?: string;
  profile_image?: string;
  website_url?: string;
  board_count?: number;
  pin_count?: number;
  follower_count?: number;
  following_count?: number;
  [key: string]: unknown;
}

/**
 * Pinterest OAuth2 service (confidential server-side flow, no PKCE).
 *
 * Key facts:
 *   - Authorization URL: https://www.pinterest.com/oauth/
 *   - Token URL: https://api.pinterest.com/v5/oauth/token
 *   - Token exchange uses HTTP Basic auth (Authorization: Basic base64(client_id:client_secret))
 *     with form-urlencoded body. Includes `continuous_refresh=true` so that each renewal gives a
 *     new refresh token with another 60 days; without it the first one ends for good.
 *   - After token exchange, call GET https://api.pinterest.com/v5/user_account with
 *     Bearer {accessToken}. Returns { username, account_type, ... }.
 *     QUIRK: Pinterest does NOT return a stable numeric user id. `username` is the only
 *     identifier and CAN CHANGE if the user renames their Pinterest account. Store username
 *     as a display hint; do NOT use it as a stable foreign key.
 *   - Default scopes (comma-delimited per Pinterest spec — NOT space-delimited):
 *     user_accounts:read,boards:read,boards:write,pins:read,pins:write
 *   - username is persisted on ConnectorInstance.metadata (non-secret).
 *   - accessToken and refreshToken live in Vault via SecretRef.
 *   - Access tokens: ~30 days. Refresh tokens: 60 days, again with each renewal.
 *   - Single-use state in Redis at kf:oauth:pinterest:state:{nonce}.
 *
 * Env vars required:
 *   PINTEREST_OAUTH_CLIENT_ID      — OAuth app client ID from Pinterest Developer portal
 *   PINTEREST_OAUTH_CLIENT_SECRET  — OAuth app client secret
 *   PINTEREST_OAUTH_STATE_SECRET   — HMAC key for signing state tokens
 *   PINTEREST_OAUTH_REDIRECT_URI   — Registered redirect URI (must match exactly in Pinterest app)
 *
 * svc renews the access token with the refresh token (refreshedAccessToken), also of a connection that no run uses (SignInRenewalSchedule).
 */
@Injectable()
export class PinterestOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'pinterest';
  protected readonly stateSecretEnvVar = 'PINTEREST_OAUTH_STATE_SECRET';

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
   * Returns true when the deployment has the required Pinterest OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Pinterest" button.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('PINTEREST_OAUTH_CLIENT_ID') && this.envOr('PINTEREST_OAUTH_CLIENT_SECRET') && this.envOr('PINTEREST_OAUTH_STATE_SECRET') && this.envOr('PINTEREST_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the Pinterest authorize URL.
   * Default scopes: user_accounts:read,boards:read,boards:write,pins:read,pins:write
   * Note: Pinterest uses comma-delimited scopes, NOT space-delimited.
   */
  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId, connectorInstanceId });
    const params = new URLSearchParams({
      client_id: this.envOr('PINTEREST_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('PINTEREST_OAUTH_REDIRECT_URI')!,
      response_type: 'code',
      // Pinterest uses comma-delimited scopes — NOT space-delimited like most OAuth providers.
      // This is a Pinterest-specific quirk; do NOT change to space-delimited.
      scope: 'user_accounts:read,boards:read,boards:write,pins:read,pins:write',
      state,
    });
    return `https://www.pinterest.com/oauth/?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Pinterest, exchanges the code at
   * https://api.pinterest.com/v5/oauth/token (HTTP Basic client auth + continuous_refresh=true),
   * fetches account identity from GET /v5/user_account, extracts username, then creates
   * a SecretRef + ConnectorInstance.
   *
   * Returns the new instance id so the callback HTML can postMessage it back to the opener.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const tokens = await this.exchangeCode(code);

    if (tokens.error || !tokens.access_token) {
      // Log the full IdP response server-side; never relay error_description to the browser (XC-oauth-F2).
      this.logger.warn('Pinterest OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'PINTEREST_OAUTH_EXCHANGE_FAILED',
        message: 'Pinterest OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'PINTEREST_OAUTH_NO_REFRESH_TOKEN',
        message: 'Pinterest did not return a refresh token. Ensure continuous_refresh=true was sent.',
      });
    }

    // Fetch account identity from /v5/user_account.
    const { id: accountId, username } = await this.fetchAccount(tokens.access_token);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'pinterest' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Pinterest at startup.
      throw new BadRequestException({ code: 'PINTEREST_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying accessToken + refreshToken.
    const secretValue = JSON.stringify({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      accessTokenExpiresAt: Date.now() + oauthExpiresInSec('pinterest', tokens.expires_in) * 1000,
    });
    // Reissue the OAuth SecretRef + repoint the ConnectorInstance in ONE txn so a
    // repoint failure can't strand the instance on the now-inactive old secret
    // (SVC-BUG-244 WS-E follow-up). The id of the account decides which
    // instance is updated, never a name.
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: accountId },
        secretName: `Pinterest OAuth — ${username} (${accountId})`,
        secretValue,
        instanceName: `Pinterest — ${username}`,
        authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2,
        metadata: {
          username,
          grantedScopes: (tokens.scope ?? '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        },
        eventSource: 'pinterest-oauth',
      },
    );

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── Pinterest API helpers ────────────────────────────────────────────────

  /**
   * Exchange an authorization code for tokens using Pinterest's token endpoint.
   *
   * Uses HTTP Basic auth (Authorization: Basic base64(client_id:client_secret))
   * with a form-urlencoded body. Includes continuous_refresh=true so the refresh
   * token rolls forward indefinitely while in use. Without this flag, Pinterest
   * refresh tokens expire after 60 days.
   */
  private async exchangeCode(code: string): Promise<PinterestOAuthTokenResponse> {
    const clientId = this.envOr('PINTEREST_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('PINTEREST_OAUTH_CLIENT_SECRET')!;
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.envOr('PINTEREST_OAUTH_REDIRECT_URI')!,
      continuous_refresh: 'true',
    });

    const resp = await fetchNoRedirect('https://api.pinterest.com/v5/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicAuth}`,
      },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`Pinterest /v5/oauth/token returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'PINTEREST_OAUTH_EXCHANGE_FAILED',
        message: `Pinterest token endpoint returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as PinterestOAuthTokenResponse;
  }

  /**
   * Fetch the account username from GET /v5/user_account.
   *
   * QUIRK: Pinterest does NOT expose a stable numeric user id. The `username`
   * field is the only identifier available — and it CAN CHANGE if the user
   * renames their Pinterest account. We store it in instance.metadata as a
   * display hint and in the SecretRef name for readability; do NOT use it as
   * a stable foreign key. This is a Pinterest API limitation with no workaround.
   */
  private async fetchAccount(accessToken: string): Promise<{ id: string; username: string }> {
    const resp = await fetchNoRedirect('https://api.pinterest.com/v5/user_account', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`Pinterest /v5/user_account returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'PINTEREST_OAUTH_USERINFO_FAILED',
        message: `Unable to fetch Pinterest user account: HTTP ${resp.status}`,
      });
    }

    const account = (await resp.json()) as PinterestUserAccountResponse;
    const username = account.username;

    if (!username || typeof username !== 'string') {
      throw new BadRequestException({
        code: 'PINTEREST_OAUTH_NO_USERNAME',
        message: 'Pinterest /v5/user_account did not return a username.',
      });
    }

    if (!account.id || typeof account.id !== 'string') {
      throw new BadRequestException({
        code: 'PINTEREST_OAUTH_NO_ACCOUNT_ID',
        message: 'Pinterest /v5/user_account did not return an account id.',
      });
    }

    return { id: account.id, username };
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'PINTEREST_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Pinterest OAuth. Set PINTEREST_OAUTH_CLIENT_ID, PINTEREST_OAUTH_CLIENT_SECRET, PINTEREST_OAUTH_STATE_SECRET, and PINTEREST_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
