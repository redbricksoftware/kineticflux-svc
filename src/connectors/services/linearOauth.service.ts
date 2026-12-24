import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, SecretRef } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { LinearClient } from '@linear/sdk';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { reissueOAuthSecretAndUpsertInstance } from './reissueOAuthInstance.util.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { oauthExpiresInSec } from './oauthRefreshToken.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';

interface LinearOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

/**
 * Linear OAuth2 service.
 *
 * Key differences from Notion OAuth:
 *
 * - Token exchange uses client_id + client_secret in the form body.
 * - Scopes are comma-separated (NOT space-separated).
 * - HAS refresh tokens — access tokens live 24 hours. Both tokens and the expiry are
 *   stored in the Vault envelope; refreshedAccessToken renews them in svc.
 *   https://linear.app/developers/oauth-2-0-authentication
 * - Single global API domain (api.linear.app) — no subdomain needed.
 * - After token exchange, call LinearClient.organization to get the
 *   workspace name for the instance label.
 *
 * Env vars required:
 *   LINEAR_OAUTH_CLIENT_ID     — OAuth app client ID from linear.app/settings/api
 *   LINEAR_OAUTH_CLIENT_SECRET — OAuth app client secret
 *   LINEAR_OAUTH_STATE_SECRET  — HMAC key for signing state tokens
 *   LINEAR_OAUTH_REDIRECT_URI  — Registered redirect URI (must match exactly)
 *
 * State redis key: `kf:oauth:linear:state:<nonce>` (single-use enforcement).
 */
@Injectable()
export class LinearOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'linear';
  protected readonly stateSecretEnvVar = 'LINEAR_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(SecretRef, 'read')
    private readonly secretRefRead: Repository<SecretRef>,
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
   * Returns true when the deployment has the required Linear OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Linear"
   * button. See the Jira pattern for the deployment-gate rationale.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('LINEAR_OAUTH_CLIENT_ID') && this.envOr('LINEAR_OAUTH_CLIENT_SECRET') && this.envOr('LINEAR_OAUTH_STATE_SECRET') && this.envOr('LINEAR_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the Linear authorize URL.
   * Linear uses a single global auth endpoint — no subdomain required.
   */
  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId, connectorInstanceId });
    const params = new URLSearchParams({
      client_id: this.envOr('LINEAR_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('LINEAR_OAUTH_REDIRECT_URI')!,
      response_type: 'code',
      scope: 'read,write',
      state,
    });
    return `https://linear.app/oauth/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Linear, exchanges the code using
   * client credentials in the request body (NOT Basic auth), creates a
   * SecretRef + ConnectorInstance.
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
      this.logger.warn('Linear OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'LINEAR_OAUTH_EXCHANGE_FAILED',
        message: 'Linear OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'LINEAR_OAUTH_EXCHANGE_FAILED',
        message: 'Linear did not return a refresh token. Ensure the application has offline_access scope.',
      });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'linear' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Linear at startup.
      throw new BadRequestException({ code: 'LINEAR_CONNECTOR_NOT_SEEDED' });
    }

    const workspace = await this.fetchWorkspace(tokens.access_token);

    // Reissue the OAuth SecretRef + repoint the ConnectorInstance in ONE txn so a
    // repoint failure can't strand the instance on the now-inactive old secret
    // (SVC-BUG-244 WS-E follow-up). secretName + instanceName are deterministic per
    // workspace; both tokens are stored so svc can renew the access token.
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: workspace.id },
        secretName: `Linear OAuth — ${workspace.name} (${workspace.id})`,
        secretValue: JSON.stringify({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token, accessTokenExpiresAt: Date.now() + oauthExpiresInSec('linear', tokens.expires_in) * 1000 }),
        instanceName: `Linear — ${workspace.name}`,
        authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2,
        metadata: { workspaceName: workspace.name },
        eventSource: 'linear-oauth',
      },
    );

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── Linear API helpers ───────────────────────────────────────────────────

  /**
   * Exchange an authorization code for an access token using Linear's
   * token endpoint.
   *
   * The client credentials go in the request body (Linear accepts HTTP Basic too).
   */
  private async exchangeCode(code: string): Promise<LinearOAuthTokenResponse> {
    const clientId = this.envOr('LINEAR_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('LINEAR_OAUTH_CLIENT_SECRET')!;
    const redirectUri = this.envOr('LINEAR_OAUTH_REDIRECT_URI')!;

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
    });

    const resp = await fetchNoRedirect('https://api.linear.app/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`Linear /oauth/token returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'LINEAR_OAUTH_EXCHANGE_FAILED',
        message: `Linear returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as LinearOAuthTokenResponse;
  }

  /** The workspace the token belongs to. Its name can change and can be shared; its id cannot. */
  private async fetchWorkspace(accessToken: string): Promise<{ id: string; name: string }> {
    try {
      const { id, name } = await new LinearClient({ accessToken }).organization;
      if (id) return { id, name: name || 'Linear workspace' };
    } catch (err) {
      this.logger.warn(`LinearOauthService: failed to fetch the organization: ${(err as Error).message}`);
    }
    throw new BadRequestException({ code: 'LINEAR_OAUTH_NO_WORKSPACE_ID', message: 'Linear did not say which workspace was connected. Try connecting again.' });
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'LINEAR_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Linear OAuth. Set LINEAR_OAUTH_CLIENT_ID, LINEAR_OAUTH_CLIENT_SECRET, LINEAR_OAUTH_STATE_SECRET, and LINEAR_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
