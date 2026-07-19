import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';

interface IntercomOAuthTokenResponse {
  access_token?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

/**
 * Intercom OAuth2 service.
 *
 * Key characteristics:
 *
 * - NO PKCE — Intercom uses a confidential client model with HTTP Basic auth
 *   for token exchange (client_id:client_secret in the Authorization header),
 *   same as Notion.
 * - NO subdomain — Intercom has a single global API domain (api.intercom.io).
 * - Token exchange uses HTTP Basic auth header, NOT client credentials in
 *   the request body.
 * - NO refresh tokens — Intercom access tokens are permanent until revoked.
 *   The envelope therefore stores only { accessToken }.
 * - The state payload does NOT carry a subdomain field.
 *
 * Env vars required:
 *   INTERCOM_OAUTH_CLIENT_ID     — OAuth app client ID from the Intercom Developer Hub
 *   INTERCOM_OAUTH_CLIENT_SECRET — OAuth app client secret
 *   INTERCOM_OAUTH_STATE_SECRET  — HMAC key for signing state tokens
 *   INTERCOM_OAUTH_REDIRECT_URI  — Registered redirect URI (must match exactly)
 *
 * State redis key: `kf:oauth:intercom:state:<nonce>` (single-use enforcement).
 */
@Injectable()
export class IntercomOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'intercom';
  protected readonly stateSecretEnvVar = 'INTERCOM_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    @InjectRepository(ConnectorInstance)
    private readonly instanceWrite: Repository<ConnectorInstance>,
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
   * Returns true when the deployment has the required Intercom OAuth env vars
   * set. The web modal calls this to decide whether to show the "Connect with
   * Intercom" button. Org-scoped only so the existing auth guard set applies
   * — the response is deployment-wide identical for every org.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('INTERCOM_OAUTH_CLIENT_ID') && this.envOr('INTERCOM_OAUTH_CLIENT_SECRET') && this.envOr('INTERCOM_OAUTH_STATE_SECRET') && this.envOr('INTERCOM_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the Intercom authorize
   * URL. Unlike Zendesk, Intercom uses a single global auth endpoint — no
   * subdomain.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const params = new URLSearchParams({
      client_id: this.envOr('INTERCOM_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('INTERCOM_OAUTH_REDIRECT_URI')!,
      state,
    });
    return `https://app.intercom.com/oauth?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Intercom, exchanges the code using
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
      this.logger.warn('Intercom OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'INTERCOM_OAUTH_EXCHANGE_FAILED',
        message: 'Intercom OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'intercom' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Intercom at startup.
      throw new BadRequestException({ code: 'INTERCOM_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying the OAuth access token. Intercom tokens are permanent.
    // reissueActive (not create): secretName is a CONSTANT (`Intercom OAuth`) —
    // the worst case, since an org can hold only ONE Intercom instance and every
    // reconnect reuses the exact same name. It must retire the prior active ref +
    // insert the new one atomically or UQ_secret_refs_org_name 500s every
    // reconnect (SVC-BUG-244).
    const secretName = `Intercom OAuth`;
    const secret = await this.secretRefService.reissueActive(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({ accessToken: tokens.access_token }),
      },
      payload.userId,
    );

    // 2) Upsert ConnectorInstance. The instance name is a CONSTANT (`Intercom`),
    // so detect an existing instance for (org, connector, name) and update it in
    // place — an unconditional INSERT collides on
    // UQ_connector_instances_org_name (organizationId, name) on reconnect
    // (SVC-BUG-245).
    const instanceName = `Intercom`;
    const existing = await this.instanceWrite.findOne({ where: { organizationId: payload.organizationId, connectorId: connector.connectorId, name: instanceName } });

    let saved: ConnectorInstance;
    if (existing) {
      existing.secretRefId = secret.secretRefId;
      existing.enabled = true;
      existing.metadata = {};
      saved = await this.instanceWrite.save(existing);
      this.events.emit('connector_instance.updated', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: 'intercom-oauth',
      });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.INTERCOM_OAUTH2,
        enabled: true,
        metadata: {},
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: 'intercom-oauth',
      });
    }

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── Intercom API helpers ─────────────────────────────────────────────────

  /**
   * Exchange an authorization code for an access token using Intercom's
   * token endpoint.
   *
   * IMPORTANT: Intercom requires the client credentials in an HTTP Basic auth
   * header (Authorization: Basic base64(client_id:client_secret)), NOT in
   * the request body. This is the same pattern as Notion OAuth.
   *
   * Endpoint: POST https://api.intercom.io/auth/eagle/token
   */
  private async exchangeCode(code: string): Promise<IntercomOAuthTokenResponse> {
    const clientId = this.envOr('INTERCOM_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('INTERCOM_OAUTH_CLIENT_SECRET')!;
    const redirectUri = this.envOr('INTERCOM_OAUTH_REDIRECT_URI')!;

    // Basic auth: base64(client_id:client_secret)
    const credentials = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
    });

    const resp = await fetch('https://api.intercom.io/auth/eagle/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${credentials}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'Intercom-Version': '2.11',
      },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`Intercom /auth/eagle/token returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'INTERCOM_OAUTH_EXCHANGE_FAILED',
        message: `Intercom returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as IntercomOAuthTokenResponse;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'INTERCOM_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Intercom OAuth. Set INTERCOM_OAUTH_CLIENT_ID, INTERCOM_OAUTH_CLIENT_SECRET, INTERCOM_OAUTH_STATE_SECRET, and INTERCOM_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
