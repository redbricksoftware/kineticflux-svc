import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';

interface AdrollOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface AdrollAdvertisable {
  eid?: string;
  name?: string;
  [key: string]: unknown;
}

interface AdrollAdvertisablesResponse {
  data?: {
    results?: AdrollAdvertisable[];
  };
}

/**
 * AdRoll (NextRoll) OAuth2 service (confidential server-side flow).
 *
 * Key facts:
 *   - Authorize URL: https://services.adroll.com/auth/authorize
 *   - Token URL:     https://services.adroll.com/auth/token
 *   - Scope: "all" (NextRoll's single scope granting full API access)
 *   - Token exchange: client_id + client_secret in the POST body (NOT HTTP Basic)
 *   - Access tokens expire ~24 hours; refresh tokens are ~1 year (rolling).
 *   - After token exchange, call GET /api/v1/organization/get_advertisables?apikey={clientId}
 *     with Bearer token to discover the user's advertisable EIDs.
 *     The primary advertisable EID is stored in instance.metadata.advertisableEid.
 *   - CRITICAL: Every NextRoll API call requires ?apikey={clientId} in addition to
 *     the Bearer token. The clientId is NOT a secret — it is the OAuth app's client_id.
 *     It is stored in instance.metadata so the runner can attach it to every request.
 *   - accessToken + refreshToken live in Vault via SecretRef (encrypted at rest).
 *   - advertisableEid + grantedScope are non-secret and live in instance.metadata.
 *   - Single-use state HMAC enforced via Redis nonce at `kf:oauth:adroll:state:{nonce}`.
 *
 * Env vars required:
 *   ADROLL_CLIENT_ID         — OAuth app client ID (also used as apikey on API calls)
 *   ADROLL_CLIENT_SECRET     — OAuth app client secret
 *   ADROLL_OAUTH_STATE_SECRET — HMAC key for signing state tokens
 *   ADROLL_OAUTH_REDIRECT_URI — Registered redirect URI (must match exactly in AdRoll app)
 *
 * NOTE (v1): The runner re-resolves credentials from svc on each run — it does NOT
 * automatically refresh the access token between runs. Re-connection through the
 * OAuth modal is the recovery path if the access token (~24h) expires.
 * Token refresh is a v2 concern.
 */
@Injectable()
export class AdrollOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'adroll';
  protected readonly stateSecretEnvVar = 'ADROLL_OAUTH_STATE_SECRET';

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

  /**
   * Returns true when the deployment has the required AdRoll OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with AdRoll" button.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('ADROLL_CLIENT_ID') && this.envOr('ADROLL_CLIENT_SECRET') && this.envOr('ADROLL_OAUTH_STATE_SECRET') && this.envOr('ADROLL_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the AdRoll authorize URL.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.envOr('ADROLL_CLIENT_ID')!,
      redirect_uri: this.envOr('ADROLL_OAUTH_REDIRECT_URI')!,
      scope: 'all',
      state,
    });
    return `https://services.adroll.com/auth/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by AdRoll, exchanges the code at
   * https://services.adroll.com/auth/token (client credentials in POST body),
   * fetches the primary advertisable EID from GET /api/v1/organization/get_advertisables,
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
      this.logger.warn('AdRoll OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'ADROLL_OAUTH_EXCHANGE_FAILED',
        message: 'AdRoll OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'ADROLL_OAUTH_MISSING_REFRESH_TOKEN',
        message: 'AdRoll did not return a refresh_token. Ensure the scope includes refresh token support.',
      });
    }

    // Discover the primary advertisable EID via the NextRoll API.
    const { advertisableEid, advertisableName } = await this.fetchPrimaryAdvertisable(tokens.access_token);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'adroll' } });
    if (!connector) {
      throw new BadRequestException({ code: 'ADROLL_CONNECTOR_NOT_SEEDED' });
    }

    const clientId = this.envOr('ADROLL_CLIENT_ID')!;

    // 1) SecretRef carrying accessToken + refreshToken (both sensitive).
    // reissueActive (not create): secretName is deterministic per advertisable, so
    // a reconnect must retire the prior active ref + insert the new one atomically
    // or UQ_secret_refs_org_name 500s the reconnect (SVC-BUG-244).
    const secretName = `AdRoll OAuth — ${advertisableName ?? advertisableEid}`;
    const secret = await this.secretRefService.reissueActive(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
        }),
      },
      payload.userId,
    );

    // 2) Upsert ConnectorInstance. The instance name is deterministic per
    // advertisable, so detect an existing instance for (org, connector, name) and
    // update it in place — an unconditional INSERT collides on
    // UQ_connector_instances_org_name (organizationId, name) on reconnect
    // (SVC-BUG-245). advertisableEid and clientId are non-sensitive — stored on
    // metadata so the runner can use them without re-fetching the advertisables
    // list on every run.
    const instanceName = `AdRoll — ${advertisableName ?? advertisableEid}`;
    const newMetadata = {
      advertisableEid,
      advertisableName: advertisableName ?? null,
      clientId,
      grantedScope: tokens.scope ?? 'all',
    };
    const existing = await this.instanceWrite.findOne({ where: { organizationId: payload.organizationId, connectorId: connector.connectorId, name: instanceName } });

    let saved: ConnectorInstance;
    if (existing) {
      existing.secretRefId = secret.secretRefId;
      existing.enabled = true;
      existing.metadata = newMetadata;
      saved = await this.instanceWrite.save(existing);
      this.events.emit('connector_instance.updated', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: 'adroll-oauth',
      });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.ADROLL_OAUTH2,
        enabled: true,
        metadata: newMetadata,
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: 'adroll-oauth',
      });
    }

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── AdRoll API helpers ───────────────────────────────────────────────────

  /**
   * Exchange an authorization code for tokens at the AdRoll token endpoint.
   *
   * AdRoll uses POST with client_id and client_secret in the request BODY
   * (not HTTP Basic auth like Xero). This is the standard OAuth2 body-params
   * format for confidential clients.
   */
  private async exchangeCode(code: string): Promise<AdrollOAuthTokenResponse> {
    const clientId = this.envOr('ADROLL_CLIENT_ID')!;
    const clientSecret = this.envOr('ADROLL_CLIENT_SECRET')!;
    const redirectUri = this.envOr('ADROLL_OAUTH_REDIRECT_URI')!;

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
    });

    const resp = await fetch('https://services.adroll.com/auth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`AdRoll /auth/token returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'ADROLL_OAUTH_EXCHANGE_FAILED',
        message: `AdRoll token endpoint returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as AdrollOAuthTokenResponse;
  }

  /**
   * Fetch the user's primary advertisable EID via the NextRoll CRUD API.
   *
   * GET /api/v1/organization/get_advertisables?apikey={clientId}
   * Authorization: Bearer {accessToken}
   *
   * Returns the first advertisable's EID and name, which are stored in
   * instance.metadata for use by runner components.
   *
   * Fails with ADROLL_OAUTH_NO_ADVERTISABLES if the account has no advertisables.
   */
  private async fetchPrimaryAdvertisable(accessToken: string): Promise<{ advertisableEid: string; advertisableName: string | null }> {
    const clientId = this.envOr('ADROLL_CLIENT_ID')!;
    const url = `https://api.nextroll.com/api/v1/organization/get_advertisables?apikey=${encodeURIComponent(clientId)}`;

    const resp = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`AdRoll /api/v1/organization/get_advertisables returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'ADROLL_OAUTH_NO_ADVERTISABLES',
        message: `Unable to fetch AdRoll advertisables: HTTP ${resp.status}`,
      });
    }

    const response = (await resp.json()) as AdrollAdvertisablesResponse;
    const results = response?.data?.results;

    if (!Array.isArray(results) || results.length === 0) {
      throw new BadRequestException({
        code: 'ADROLL_OAUTH_NO_ADVERTISABLES',
        message: 'No AdRoll advertisables found. Ensure the account has access to at least one advertisable.',
      });
    }

    const primary = results[0];
    if (typeof primary.eid !== 'string' || !primary.eid) {
      this.logger.error(`AdRoll /get_advertisables returned advertisable without EID`);
      throw new BadRequestException({
        code: 'ADROLL_OAUTH_INVALID_ADVERTISABLE',
        message: 'AdRoll returned an advertisable without a valid EID.',
      });
    }

    return {
      advertisableEid: primary.eid,
      advertisableName: typeof primary.name === 'string' ? primary.name : null,
    };
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'ADROLL_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured AdRoll OAuth. Set ADROLL_CLIENT_ID, ADROLL_CLIENT_SECRET, ADROLL_OAUTH_STATE_SECRET, and ADROLL_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
