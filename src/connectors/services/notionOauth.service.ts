import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, SecretRef } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { reissueOAuthSecretAndUpsertInstance } from './reissueOAuthInstance.util.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';

interface NotionOAuthTokenResponse {
  access_token?: string;
  token_type?: string;
  bot_id?: string;
  workspace_name?: string;
  workspace_icon?: string;
  workspace_id?: string;
  owner?: {
    type?: string;
    user?: {
      name?: string;
      id?: string;
    };
  };
  error?: string;
  error_description?: string;
}

/**
 * Notion OAuth2 service.
 *
 * Key differences from Zendesk OAuth:
 *
 * - NO PKCE — Notion uses a confidential client model with Basic auth for
 *   token exchange (client_id:client_secret in the Authorization header).
 * - NO subdomain — Notion has a single global API domain (api.notion.com).
 * - Token exchange uses HTTP Basic auth header, NOT client credentials in
 *   the request body.
 * - NO refresh tokens — Notion access tokens are permanent until revoked.
 *   The envelope therefore stores only { accessToken }.
 * - The state payload does NOT carry a subdomain field.
 *
 * Env vars required:
 *   NOTION_OAUTH_CLIENT_ID     — OAuth app client ID from notion.so/my-integrations
 *   NOTION_OAUTH_CLIENT_SECRET — OAuth app client secret
 *   NOTION_OAUTH_STATE_SECRET  — HMAC key for signing state tokens
 *   NOTION_OAUTH_REDIRECT_URI  — Registered redirect URI (must match exactly)
 *
 * State redis key: `kf:oauth:notion:state:<nonce>` (single-use enforcement).
 */
@Injectable()
export class NotionOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'notion';
  protected readonly stateSecretEnvVar = 'NOTION_OAUTH_STATE_SECRET';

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
   * Returns true when the deployment has the required Notion OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Notion"
   * button. See the Zendesk pattern for the deployment-gate rationale.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('NOTION_OAUTH_CLIENT_ID') && this.envOr('NOTION_OAUTH_CLIENT_SECRET') && this.envOr('NOTION_OAUTH_STATE_SECRET') && this.envOr('NOTION_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the Notion authorize URL.
   * Unlike Zendesk, Notion uses a single global auth endpoint — no subdomain.
   */
  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId, connectorInstanceId });
    const params = new URLSearchParams({
      client_id: this.envOr('NOTION_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('NOTION_OAUTH_REDIRECT_URI')!,
      response_type: 'code',
      owner: 'user',
      state,
    });
    return `https://api.notion.com/v1/oauth/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Notion, exchanges the code using
   * Basic auth (client_id:client_secret), creates a SecretRef + ConnectorInstance.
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
      this.logger.warn('Notion OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'NOTION_OAUTH_EXCHANGE_FAILED',
        message: 'Notion OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    const workspaceId = tokens.workspace_id;
    if (!workspaceId) {
      throw new BadRequestException({ code: 'NOTION_OAUTH_NO_WORKSPACE_ID', message: 'Notion did not say which workspace was connected. Try connecting again.' });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'notion' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Notion at startup.
      throw new BadRequestException({ code: 'NOTION_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying the OAuth access token. Notion tokens are permanent.
    const workspaceName = tokens.workspace_name ?? 'Notion workspace';
    // Reissue the OAuth SecretRef + repoint the ConnectorInstance in ONE txn so a
    // repoint failure can't strand the instance on the now-inactive old secret
    // (SVC-BUG-244 WS-E follow-up). secretName + instanceName are deterministic per
    // workspace, so a reconnect retires the prior ref + upserts the instance in place.
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: workspaceId, storedAs: { workspaceId } },
        secretName: `Notion OAuth — ${workspaceName} (${workspaceId})`,
        secretValue: JSON.stringify({ accessToken: tokens.access_token }),
        instanceName: `Notion — ${workspaceName}`,
        authType: ConnectorAuthTypeENUM.NOTION_OAUTH2,
        metadata: { workspaceName: tokens.workspace_name ?? null, workspaceId },
        eventSource: 'notion-oauth',
      },
    );

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── Notion API helpers ───────────────────────────────────────────────────

  /**
   * Exchange an authorization code for an access token using Notion's
   * token endpoint.
   *
   * IMPORTANT: Notion requires the client credentials in an HTTP Basic auth
   * header (Authorization: Basic base64(client_id:client_secret)), NOT in
   * the request body. This is the key difference from most OAuth providers.
   */
  private async exchangeCode(code: string): Promise<NotionOAuthTokenResponse> {
    const clientId = this.envOr('NOTION_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('NOTION_OAUTH_CLIENT_SECRET')!;
    const redirectUri = this.envOr('NOTION_OAUTH_REDIRECT_URI')!;

    // Basic auth: base64(client_id:client_secret)
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    });

    const resp = await fetchNoRedirect('https://api.notion.com/v1/oauth/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`Notion /v1/oauth/token returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'NOTION_OAUTH_EXCHANGE_FAILED',
        message: `Notion returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as NotionOAuthTokenResponse;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'NOTION_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Notion OAuth. Set NOTION_OAUTH_CLIENT_ID, NOTION_OAUTH_CLIENT_SECRET, NOTION_OAUTH_STATE_SECRET, and NOTION_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
