import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';

interface ZoomOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface ZoomUsersMeResponse {
  id?: string;
  account_id?: string;
  email?: string;
  first_name?: string;
  last_name?: string;
  type?: number;
  [key: string]: unknown;
}

/**
 * Zoom OAuth2 service (confidential server-side flow, no PKCE).
 *
 * Key facts:
 *   - Zoom uses a single global authorize endpoint: zoom.us/oauth/authorize
 *   - Token endpoint: zoom.us/oauth/token with HTTP Basic client auth
 *     (Authorization: Basic base64(client_id:client_secret), NOT body params).
 *   - After token exchange, call GET https://api.zoom.us/v2/users/me to
 *     discover userId (id field) and accountId (account_id field).
 *   - Fail with ZOOM_OAUTH_MISSING_USER_ID if /users/me returns no id.
 *   - Access tokens expire in 1 hour; refresh tokens are 90 days (rolling).
 *   - Refresh tokens rotate on each use — must rotate on each refresh.
 *   - userId + accountId persisted on ConnectorInstance.metadata;
 *     accessToken + refreshToken in SecretRef JSON.
 *   - Single-use state in Redis at kf:oauth:zoom:state:{nonce}.
 *
 * Scopes: user:read meeting:read meeting:write recording:read
 *
 * Env vars required:
 *   ZOOM_OAUTH_CLIENT_ID      — OAuth app client ID from marketplace.zoom.us
 *   ZOOM_OAUTH_CLIENT_SECRET  — OAuth app client secret
 *   ZOOM_OAUTH_STATE_SECRET   — HMAC key for signing state tokens
 *   ZOOM_OAUTH_REDIRECT_URI   — Registered redirect URI (must match exactly in Zoom app config)
 *
 * State redis key: `kf:oauth:zoom:state:<nonce>` (single-use enforcement).
 *
 * NOTE (v1): The runner re-resolves credentials from svc on each run — it does NOT
 * automatically refresh the access token between runs. Re-connection through the
 * OAuth modal is the recovery path if the access token (1-hour lifetime) expires.
 * Refresh token rotation is a v2 concern.
 */
@Injectable()
export class ZoomOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'zoom';
  protected readonly stateSecretEnvVar = 'ZOOM_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(ConnectorInstance)
    private readonly instanceWrite: Repository<ConnectorInstance>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
    private readonly config: ConfigService,
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

  /**
   * Returns true when the deployment has the required Zoom OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Zoom" button.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('ZOOM_OAUTH_CLIENT_ID') && this.envOr('ZOOM_OAUTH_CLIENT_SECRET') && this.envOr('ZOOM_OAUTH_STATE_SECRET') && this.envOr('ZOOM_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the Zoom authorize URL.
   * Zoom uses a single global auth endpoint (zoom.us/oauth/authorize) — no subdomain needed.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.envOr('ZOOM_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('ZOOM_OAUTH_REDIRECT_URI')!,
      scope: 'user:read meeting:read meeting:write recording:read',
      state,
    });
    return `https://zoom.us/oauth/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Zoom, exchanges the code at
   * https://zoom.us/oauth/token (HTTP Basic client auth),
   * fetches userId + accountId from GET /v2/users/me,
   * then creates a SecretRef + ConnectorInstance.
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
      this.logger.warn('Zoom OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'ZOOM_OAUTH_EXCHANGE_FAILED',
        message: 'Zoom OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'ZOOM_OAUTH_MISSING_REFRESH_TOKEN',
        message: 'Zoom did not return a refresh_token.',
      });
    }

    // Fetch the userId and accountId from the Zoom users/me endpoint.
    const { userId, accountId } = await this.fetchUserIdentity(tokens.access_token);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'zoom' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Zoom at startup.
      throw new BadRequestException({ code: 'ZOOM_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying accessToken + refreshToken (both sensitive).
    const secretName = `Zoom OAuth — ${userId}`;
    // reissueActive (not create): secretName is deterministic per userId, so a
    // reconnect must retire the prior active ref + insert the new one atomically
    // or UQ_secret_refs_org_name 500s the reconnect (SVC-BUG-244).
    const secret = await this.secretRefService.reissueActive(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token }),
      },
      payload.userId,
    );

    // 2) Upsert ConnectorInstance: detect an existing instance for (org, userId)
    // and update in place to avoid colliding on UQ_connector_instances_org_name when
    // reconnecting the same Zoom account (svc-14-F1).
    const instanceName = `Zoom — ${userId}`;
    const newMetadata = { userId, accountId, grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean) };

    const existing = await this.instanceWrite.findOne({ where: { organizationId: payload.organizationId, connectorId: connector.connectorId, name: instanceName } });

    let saved: ConnectorInstance;
    if (existing) {
      existing.secretRefId = secret.secretRefId;
      existing.enabled = true;
      existing.metadata = newMetadata;
      saved = await this.instanceWrite.save(existing);
      this.events.emit('connector_instance.updated', { organizationId: payload.organizationId, connectorInstanceId: saved.connectorInstanceId, actorUserId: payload.userId, source: 'zoom-oauth' });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2,
        enabled: true,
        metadata: newMetadata,
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', { organizationId: payload.organizationId, connectorInstanceId: saved.connectorInstanceId, actorUserId: payload.userId, source: 'zoom-oauth' });
    }

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── Zoom API helpers ────────────────────────────────────────────────────

  /**
   * Exchange an authorization code for tokens using Zoom's token endpoint.
   *
   * Zoom requires HTTP Basic auth for the client credentials (Authorization header
   * = `Basic base64(client_id:client_secret)`), NOT body params.
   * This is a confidential client — credentials MUST NOT go in the body.
   */
  private async exchangeCode(code: string): Promise<ZoomOAuthTokenResponse> {
    const clientId = this.envOr('ZOOM_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('ZOOM_OAUTH_CLIENT_SECRET')!;
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.envOr('ZOOM_OAUTH_REDIRECT_URI')!,
    });

    const resp = await fetch('https://zoom.us/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicAuth}`,
      },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`Zoom /oauth/token returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'ZOOM_OAUTH_EXCHANGE_FAILED',
        message: `Zoom token endpoint returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as ZoomOAuthTokenResponse;
  }

  /**
   * Fetch the userId and accountId from GET /v2/users/me.
   *
   * userId (id field) is the Zoom user UUID (~22 chars, base64-ish).
   * accountId (account_id field) scopes the account.
   *
   * Fails with ZOOM_OAUTH_MISSING_USER_ID if the response has no id field.
   */
  private async fetchUserIdentity(accessToken: string): Promise<{ userId: string; accountId: string }> {
    const resp = await fetch('https://api.zoom.us/v2/users/me', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });

    if (!resp.ok) {
      this.logger.warn(`Zoom /v2/users/me returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'ZOOM_OAUTH_MISSING_USER_ID',
        message: `Unable to fetch Zoom user identity: HTTP ${resp.status}`,
      });
    }

    const user = (await resp.json()) as ZoomUsersMeResponse;

    if (typeof user.id !== 'string' || !user.id) {
      throw new BadRequestException({
        code: 'ZOOM_OAUTH_MISSING_USER_ID',
        message: 'Zoom /v2/users/me did not return a user id.',
      });
    }

    const userId = user.id;
    const accountId = typeof user.account_id === 'string' ? user.account_id : '';

    return { userId, accountId };
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  protected override envOr(name: string): string | undefined {
    // Read deployment config via ConfigService (PATTERN-CONFIG) rather than
    // touching process.env directly. Same env var NAMES, same runtime values.
    const v = this.config.get<string>(name);
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'ZOOM_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Zoom OAuth. Set ZOOM_OAUTH_CLIENT_ID, ZOOM_OAUTH_CLIENT_SECRET, ZOOM_OAUTH_STATE_SECRET, and ZOOM_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
