import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService, type AuthCodeOauthStatePayload } from './authCodeOauthBase.service.js';

export type RingcentralEnvironment = 'sandbox' | 'production';

/**
 * RingCentral carries `environment` (sandbox|production) in the HMAC-signed
 * state so the callback uses the matching token endpoint — analogous to
 * Shopify carrying `shop`.
 */
interface RingcentralStatePayload extends AuthCodeOauthStatePayload {
  environment: RingcentralEnvironment;
}

interface RingcentralOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface RingcentralExtensionResponse {
  // RingCentral returns numeric ids as JSON numbers; allow string too for
  // forward-compat. Constrained (not `unknown`) so String() is base-to-string safe.
  id?: string | number;
  account?: { id?: string | number };
  extensionNumber?: string;
  [key: string]: unknown;
}

/**
 * RingCentral OAuth2 service (confidential server-side flow, no PKCE).
 *
 * Key facts:
 *   - Environment toggle: sandbox uses platform.devtest.ringcentral.com;
 *     production uses platform.ringcentral.com.
 *   - The environment is embedded in the HMAC-signed state token so the callback
 *     knows which token endpoint to use.
 *   - Token exchange: HTTP Basic auth (clientId:clientSecret). Body:
 *     grant_type=authorization_code&code=<code>&redirect_uri=<redirect_uri>
 *   - After token exchange, call GET /restapi/v1.0/account/~/extension/~ to
 *     discover accountId (response.account.id) and extensionId (response.id).
 *   - accessToken + refreshToken → Vault (SecretRef JSON).
 *   - environment + accountId + extensionId → ConnectorInstance.metadata.
 *   - Single-use state nonce in Redis at kf:oauth:ringcentral:state:{nonce}.
 *
 * The state plumbing (HMAC sign/verify with timingSafeEqual, nonce guard,
 * single-use Redis claim, replay/expiry error codes, env reader) is inherited
 * from {@link AuthCodeOauthBaseService}; only the RingCentral-specific
 * `environment` extra-field validation is overridden.
 *
 * Access tokens: ~1 hour. Refresh tokens: ~7 days (rotates on each use).
 * v1 deferred-refresh: stale token forces re-connect via OAuth modal.
 *
 * Scopes: ReadAccounts ReadCallLog ReadMessages SMS
 *
 * Env vars required:
 *   RINGCENTRAL_OAUTH_CLIENT_ID     — OAuth app client ID from developers.ringcentral.com
 *   RINGCENTRAL_OAUTH_CLIENT_SECRET — OAuth app client secret
 *   RINGCENTRAL_OAUTH_STATE_SECRET  — HMAC key for signing state tokens
 *   RINGCENTRAL_OAUTH_REDIRECT_URI  — Registered redirect URI
 *
 * Authorize URL:
 *   sandbox:    https://platform.devtest.ringcentral.com/restapi/oauth/authorize
 *   production: https://platform.ringcentral.com/restapi/oauth/authorize
 *
 * Token URL:
 *   sandbox:    https://platform.devtest.ringcentral.com/restapi/oauth/token
 *   production: https://platform.ringcentral.com/restapi/oauth/token
 */
@Injectable()
export class RingcentralOauthService extends AuthCodeOauthBaseService<RingcentralStatePayload> {
  protected readonly statePrefix = 'ringcentral';
  protected readonly stateSecretEnvVar = 'RINGCENTRAL_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(ConnectorInstance)
    private readonly instanceWrite: Repository<ConnectorInstance>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

  isConfigured(): boolean {
    return Boolean(this.envOr('RINGCENTRAL_OAUTH_CLIENT_ID') && this.envOr('RINGCENTRAL_OAUTH_CLIENT_SECRET') && this.envOr('RINGCENTRAL_OAUTH_STATE_SECRET') && this.envOr('RINGCENTRAL_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints an HMAC-signed state token (embedding environment) and returns the
   * RingCentral authorize URL for the requested environment.
   */
  buildAuthorizeUrl(organizationId: string, userId: string, environment: RingcentralEnvironment): string {
    this.requireConfigured();

    const state = this.mintRcState({ organizationId, userId, environment });
    const baseUrl = this.platformBaseUrl(environment);
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.envOr('RINGCENTRAL_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('RINGCENTRAL_OAUTH_REDIRECT_URI')!,
      scope: 'ReadAccounts ReadCallLog ReadMessages SMS',
      state,
    });
    return `${baseUrl}/restapi/oauth/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state HMAC + Redis nonce single-use claim, exchanges the
   * authorization code, discovers accountId + extensionId, and creates
   * a SecretRef + ConnectorInstance.
   *
   * Returns the new instanceId for the popup postMessage.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const { environment } = payload;

    const tokens = await this.exchangeCode(code, environment);

    if (tokens.error || !tokens.access_token) {
      // Log the full IdP response server-side; never relay error_description to the browser (XC-oauth-F2).
      this.logger.warn('RingCentral OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'RINGCENTRAL_OAUTH_EXCHANGE_FAILED',
        message: 'RingCentral OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'RINGCENTRAL_OAUTH_MISSING_REFRESH_TOKEN',
        message: 'RingCentral did not return a refresh_token.',
      });
    }

    const { accountId, extensionId } = await this.fetchIdentity(tokens.access_token, environment);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'ringcentral' } });
    if (!connector) {
      throw new BadRequestException({ code: 'RINGCENTRAL_CONNECTOR_NOT_SEEDED' });
    }

    // Vault: accessToken + refreshToken (both sensitive)
    const secretName = `RingCentral OAuth — ${accountId}`;
    // reissueActive (not create): secretName is deterministic per accountId, so a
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

    // Upsert ConnectorInstance: detect an existing instance for (org, accountId)
    // and update in place to avoid colliding on UQ_connector_instances_org_name when
    // reconnecting the same RingCentral account (svc-14-F1).
    const instanceName = `RingCentral — ${accountId}`;
    const newMetadata = { environment, accountId, extensionId, grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean) };

    const existing = await this.instanceWrite.findOne({ where: { organizationId: payload.organizationId, connectorId: connector.connectorId, name: instanceName } });

    let saved: ConnectorInstance;
    if (existing) {
      existing.secretRefId = secret.secretRefId;
      existing.enabled = true;
      existing.metadata = newMetadata;
      saved = await this.instanceWrite.save(existing);
      this.events.emit('connector_instance.updated', { organizationId: payload.organizationId, connectorInstanceId: saved.connectorInstanceId, actorUserId: payload.userId, source: 'ringcentral-oauth' });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2,
        enabled: true,
        metadata: newMetadata,
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', { organizationId: payload.organizationId, connectorInstanceId: saved.connectorInstanceId, actorUserId: payload.userId, source: 'ringcentral-oauth' });
    }

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintRcState(input: { organizationId: string; userId: string; environment: RingcentralEnvironment }): string {
    return this.signState({ ...this.makeBaseStatePayload(input.organizationId, input.userId), environment: input.environment });
  }

  /**
   * RingCentral's authorize/token endpoints are per-environment, so the
   * environment is bound into the signed state. Runs between the base-field and
   * expiry checks — same position (and error code) as the prior inline guard,
   * which rejected an absent/invalid environment with OAUTH_STATE_INVALID.
   */
  protected override validateExtraStateFields(payload: RingcentralStatePayload): void {
    if (!payload.environment || !['sandbox', 'production'].includes(payload.environment)) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload incomplete or invalid environment' });
    }
  }

  // ─── RingCentral API helpers ──────────────────────────────────────────────

  private platformBaseUrl(environment: RingcentralEnvironment): string {
    return environment === 'sandbox' ? 'https://platform.devtest.ringcentral.com' : 'https://platform.ringcentral.com';
  }

  /**
   * Exchange the authorization code for tokens via HTTP Basic auth.
   *
   * RingCentral requires clientId:clientSecret in Basic Authorization header.
   * Body is application/x-www-form-urlencoded.
   */
  private async exchangeCode(code: string, environment: RingcentralEnvironment): Promise<RingcentralOAuthTokenResponse> {
    const clientId = this.envOr('RINGCENTRAL_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('RINGCENTRAL_OAUTH_CLIENT_SECRET')!;
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.envOr('RINGCENTRAL_OAUTH_REDIRECT_URI')!,
    });

    const baseUrl = this.platformBaseUrl(environment);
    const resp = await fetch(`${baseUrl}/restapi/oauth/token`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicAuth}`,
      },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`RingCentral /restapi/oauth/token returned HTTP ${resp.status} (env=${environment})`);
      throw new BadRequestException({
        code: 'RINGCENTRAL_OAUTH_EXCHANGE_FAILED',
        message: `RingCentral token endpoint returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as RingcentralOAuthTokenResponse;
  }

  /**
   * Fetch the accountId and extensionId from
   * GET /restapi/v1.0/account/~/extension/~
   *
   * Response: { id: extensionId, account: { id: accountId }, ... }
   */
  private async fetchIdentity(accessToken: string, environment: RingcentralEnvironment): Promise<{ accountId: string; extensionId: string }> {
    const baseUrl = this.platformBaseUrl(environment);
    const resp = await fetch(`${baseUrl}/restapi/v1.0/account/~/extension/~`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });

    if (!resp.ok) {
      this.logger.warn(`RingCentral identity endpoint returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'RINGCENTRAL_OAUTH_IDENTITY_FAILED',
        message: `Unable to fetch RingCentral identity: HTTP ${resp.status}`,
      });
    }

    const ext = (await resp.json()) as RingcentralExtensionResponse;

    if (ext.id === undefined || ext.id === null) {
      throw new BadRequestException({
        code: 'RINGCENTRAL_OAUTH_IDENTITY_FAILED',
        message: 'RingCentral /extension/~ did not return an extension id.',
      });
    }

    const extensionId = String(ext.id);

    // account.id is required — the runner uses it to route the per-account API
    // base URL. An empty accountId silently creates a malformed ConnectorInstance
    // that passes test-connection but fails at flow-run time (svc-14-F6).
    if (typeof ext.account !== 'object' || ext.account === null || ext.account.id === undefined || ext.account.id === null) {
      throw new BadRequestException({
        code: 'RINGCENTRAL_OAUTH_IDENTITY_FAILED',
        message: 'RingCentral /extension/~ did not return an account id.',
      });
    }

    const accountId = String(ext.account.id);
    return { accountId, extensionId };
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'RINGCENTRAL_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured RingCentral OAuth. Set RINGCENTRAL_OAUTH_CLIENT_ID, RINGCENTRAL_OAUTH_CLIENT_SECRET, RINGCENTRAL_OAUTH_STATE_SECRET, and RINGCENTRAL_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
