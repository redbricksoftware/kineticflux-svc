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

interface XeroOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface XeroConnection {
  id: string;
  tenantId: string;
  tenantType: string;
  tenantName?: string;
  [key: string]: unknown;
}

/**
 * Xero OAuth2 service (confidential server-side flow, no PKCE).
 *
 * Key facts vs Jira OAuth:
 *   - Xero uses a SINGLE global authorize endpoint: login.xero.com/identity/connect/authorize
 *   - Token endpoint: identity.xero.com/connect/token with HTTP Basic client auth
 *     (Authorization: Basic base64(client_id:client_secret), NOT body params).
 *   - After token exchange, call GET https://api.xero.com/connections with Bearer
 *     to discover tenant IDs. Pick first tenantType === 'ORGANISATION'.
 *   - Fail with XERO_OAUTH_NO_TENANTS if zero ORGANISATION-type tenants.
 *   - tenantId is UUID-validated (/^[0-9a-f-]{36}$/i) before use.
 *   - Access tokens expire in 30 minutes; refresh tokens are 60 days (rolling).
 *   - Refresh tokens are single-use — must rotate on each refresh.
 *   - tenantId persisted on ConnectorInstance.metadata; accessToken+refreshToken in SecretRef JSON.
 *   - Single-use state in Redis at kf:oauth:xero:state:{nonce}.
 *
 * Scopes: accounting.transactions accounting.contacts accounting.settings offline_access
 *
 * Env vars required:
 *   XERO_OAUTH_CLIENT_ID      — OAuth app client ID from developer.xero.com
 *   XERO_OAUTH_CLIENT_SECRET  — OAuth app client secret
 *   XERO_OAUTH_STATE_SECRET   — HMAC key for signing state tokens
 *   XERO_OAUTH_REDIRECT_URI   — Registered redirect URI (must match exactly in Xero app config)
 *
 * State redis key: `kf:oauth:xero:state:<nonce>` (single-use enforcement).
 *
 * NOTE (v1): The runner re-resolves credentials from svc on each run — it does NOT
 * automatically refresh the access token between runs. Re-connection through the
 * OAuth modal is the recovery path if the access token (30-min lifetime) expires.
 * Refresh token rotation is a v2 concern.
 */
@Injectable()
export class XeroOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'xero';
  protected readonly stateSecretEnvVar = 'XERO_OAUTH_STATE_SECRET';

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
   * Returns true when the deployment has the required Xero OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Xero" button.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('XERO_OAUTH_CLIENT_ID') && this.envOr('XERO_OAUTH_CLIENT_SECRET') && this.envOr('XERO_OAUTH_STATE_SECRET') && this.envOr('XERO_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the Xero authorize URL.
   * Xero uses a single global auth endpoint (login.xero.com) — no subdomain needed.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.envOr('XERO_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('XERO_OAUTH_REDIRECT_URI')!,
      scope: 'accounting.transactions accounting.contacts accounting.settings offline_access',
      state,
    });
    return `https://login.xero.com/identity/connect/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Xero, exchanges the code at
   * https://identity.xero.com/connect/token (HTTP Basic client auth),
   * fetches the first ORGANISATION-type tenant from GET /connections,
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
      this.logger.warn('Xero OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'XERO_OAUTH_EXCHANGE_FAILED',
        message: 'Xero OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'XERO_OAUTH_MISSING_REFRESH_TOKEN',
        message: 'Xero did not return a refresh_token. Ensure the offline_access scope is requested.',
      });
    }

    // Fetch the tenant ID from the Xero connections endpoint.
    // Pick the first connection with tenantType === 'ORGANISATION'.
    const tenantId = await this.fetchTenantId(tokens.access_token);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'xero' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Xero at startup.
      throw new BadRequestException({ code: 'XERO_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying accessToken + refreshToken (both sensitive).
    const secretName = `Xero OAuth — ${tenantId}`;
    // reissueActive (not create): secretName is deterministic per tenantId, so a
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

    // 2) Upsert ConnectorInstance: detect an existing instance for (org, tenantId)
    // and update in place to avoid colliding on UQ_connector_instances_org_name when
    // reconnecting the same Xero tenant (svc-14-F1).
    const instanceName = `Xero — ${tenantId}`;
    const newMetadata = { tenantId, grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean) };

    const existing = await this.instanceWrite.findOne({ where: { organizationId: payload.organizationId, connectorId: connector.connectorId, name: instanceName } });

    let saved: ConnectorInstance;
    if (existing) {
      existing.secretRefId = secret.secretRefId;
      existing.enabled = true;
      existing.metadata = newMetadata;
      saved = await this.instanceWrite.save(existing);
      this.events.emit('connector_instance.updated', { organizationId: payload.organizationId, connectorInstanceId: saved.connectorInstanceId, actorUserId: payload.userId, source: 'xero-oauth' });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.XERO_OAUTH2,
        enabled: true,
        metadata: newMetadata,
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', { organizationId: payload.organizationId, connectorInstanceId: saved.connectorInstanceId, actorUserId: payload.userId, source: 'xero-oauth' });
    }

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── Xero API helpers ────────────────────────────────────────────────────

  /**
   * Exchange an authorization code for tokens using Xero's token endpoint.
   *
   * Xero requires HTTP Basic auth for the client credentials (Authorization header
   * = `Basic base64(client_id:client_secret)`), unlike Jira which puts them in the
   * body. This is a confidential client — credentials MUST NOT go in the body.
   */
  private async exchangeCode(code: string): Promise<XeroOAuthTokenResponse> {
    const clientId = this.envOr('XERO_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('XERO_OAUTH_CLIENT_SECRET')!;
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.envOr('XERO_OAUTH_REDIRECT_URI')!,
    });

    const resp = await fetch('https://identity.xero.com/connect/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicAuth}`,
      },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`Xero /connect/token returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'XERO_OAUTH_EXCHANGE_FAILED',
        message: `Xero token endpoint returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as XeroOAuthTokenResponse;
  }

  /**
   * Fetch the first ORGANISATION-type tenant from the Xero connections endpoint.
   * tenantId is UUID-validated (/^[0-9a-f-]{36}$/i) before returning.
   *
   * Fails with XERO_OAUTH_NO_TENANTS if zero ORGANISATION-type tenants are found.
   *
   * Security: the tenantId is UUID-validated before it can be embedded in any URL
   * or header. This prevents SSRF/injection via a crafted tenant ID.
   */
  private async fetchTenantId(accessToken: string): Promise<string> {
    const resp = await fetch('https://api.xero.com/connections', {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    });

    if (!resp.ok) {
      this.logger.warn(`Xero /connections returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'XERO_OAUTH_NO_TENANTS',
        message: `Unable to fetch Xero connections: HTTP ${resp.status}`,
      });
    }

    const connections = (await resp.json()) as XeroConnection[];
    if (!Array.isArray(connections)) {
      throw new BadRequestException({
        code: 'XERO_OAUTH_NO_TENANTS',
        message: 'Xero /connections did not return an array.',
      });
    }

    const org = connections.find((c) => c.tenantType === 'ORGANISATION');
    if (!org) {
      throw new BadRequestException({
        code: 'XERO_OAUTH_NO_TENANTS',
        message: 'No Xero organisation tenants found. Ensure the account has access to at least one Xero organisation.',
      });
    }

    const tenantId = org.tenantId;
    // UUID validation: /^[0-9a-f-]{36}$/i — per security review requirement.
    if (!/^[0-9a-f-]{36}$/i.test(tenantId)) {
      this.logger.error(`Xero /connections returned invalid tenantId: "${tenantId}"`);
      throw new BadRequestException({
        code: 'XERO_OAUTH_INVALID_TENANT_ID',
        message: 'Xero returned an invalid tenant ID format.',
      });
    }

    return tenantId;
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
        code: 'XERO_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Xero OAuth. Set XERO_OAUTH_CLIENT_ID, XERO_OAUTH_CLIENT_SECRET, XERO_OAUTH_STATE_SECRET, and XERO_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
