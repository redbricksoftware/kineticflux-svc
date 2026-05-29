import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

export type RingcentralEnvironment = 'sandbox' | 'production';

interface StatePayload {
  organizationId: string;
  userId: string;
  environment: RingcentralEnvironment;
  connectorInstanceId?: string;
  nonce: string;
  expiresAt: number;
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
  id?: unknown;
  account?: { id?: unknown };
  extensionNumber?: string;
  [key: string]: unknown;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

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
export class RingcentralOauthService {
  private readonly logger = new Logger(RingcentralOauthService.name);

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
  ) {}

  isConfigured(): boolean {
    return Boolean(
      this.envOr('RINGCENTRAL_OAUTH_CLIENT_ID') &&
        this.envOr('RINGCENTRAL_OAUTH_CLIENT_SECRET') &&
        this.envOr('RINGCENTRAL_OAUTH_STATE_SECRET') &&
        this.envOr('RINGCENTRAL_OAUTH_REDIRECT_URI'),
    );
  }

  /**
   * Mints an HMAC-signed state token (embedding environment) and returns the
   * RingCentral authorize URL for the requested environment.
   */
  buildAuthorizeUrl(
    organizationId: string,
    userId: string,
    environment: RingcentralEnvironment,
    connectorInstanceId?: string,
  ): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId, environment, connectorInstanceId });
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
  async handleCallback(
    code: string,
    state: string,
  ): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const { environment } = payload;

    const tokens = await this.exchangeCode(code, environment);

    if (tokens.error || !tokens.access_token) {
      throw new BadRequestException({
        code: 'RINGCENTRAL_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'RingCentral rejected the OAuth code.',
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
    const secret = await this.secretRefService.create(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token }),
      },
      payload.userId,
    );

    // Instance: environment + accountId + extensionId on metadata (non-secret)
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `RingCentral — ${accountId}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.RINGCENTRAL_OAUTH2,
      enabled: true,
      metadata: {
        environment,
        accountId,
        extensionId,
        grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean),
      },
    });
    const saved = await this.instanceWrite.save(instance);

    await this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'ringcentral-oauth',
    });

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintState(input: {
    organizationId: string;
    userId: string;
    environment: RingcentralEnvironment;
    connectorInstanceId?: string;
  }): string {
    const payload: StatePayload = {
      organizationId: input.organizationId,
      userId: input.userId,
      environment: input.environment,
      connectorInstanceId: input.connectorInstanceId,
      nonce: randomBytes(16).toString('hex'),
      expiresAt: Date.now() + STATE_TTL_MS,
    };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = this.hmac(body);
    return `${body}.${sig}`;
  }

  private async verifyState(state: string | undefined): Promise<StatePayload> {
    if (!state || typeof state !== 'string') {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state missing' });
    }
    const dot = state.indexOf('.');
    if (dot <= 0 || dot === state.length - 1) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state malformed' });
    }
    const body = state.slice(0, dot);
    const sig = state.slice(dot + 1);
    const expected = this.hmac(body);

    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expected);
    if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state signature mismatch' });
    }

    let payload: StatePayload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as StatePayload;
    } catch {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload unparseable' });
    }

    if (
      !payload?.organizationId ||
      !payload?.userId ||
      !payload?.environment ||
      !['sandbox', 'production'].includes(payload.environment) ||
      typeof payload.expiresAt !== 'number' ||
      typeof payload.nonce !== 'string' ||
      !payload.nonce
    ) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload incomplete or invalid environment' });
    }
    if (payload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(
      `kf:oauth:ringcentral:state:${payload.nonce}`,
      '1',
      'EX',
      ttlSeconds,
      'NX',
    );
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }

    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('RINGCENTRAL_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── RingCentral API helpers ──────────────────────────────────────────────

  private platformBaseUrl(environment: RingcentralEnvironment): string {
    return environment === 'sandbox'
      ? 'https://platform.devtest.ringcentral.com'
      : 'https://platform.ringcentral.com';
  }

  /**
   * Exchange the authorization code for tokens via HTTP Basic auth.
   *
   * RingCentral requires clientId:clientSecret in Basic Authorization header.
   * Body is application/x-www-form-urlencoded.
   */
  private async exchangeCode(
    code: string,
    environment: RingcentralEnvironment,
  ): Promise<RingcentralOAuthTokenResponse> {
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
  private async fetchIdentity(
    accessToken: string,
    environment: RingcentralEnvironment,
  ): Promise<{ accountId: string; extensionId: string }> {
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
    const accountId =
      typeof ext.account === 'object' && ext.account !== null && ext.account.id !== undefined
        ? String(ext.account.id)
        : '';

    return { accountId, extensionId };
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'RINGCENTRAL_OAUTH_NOT_CONFIGURED',
        message:
          'This deployment has not configured RingCentral OAuth. Set RINGCENTRAL_OAUTH_CLIENT_ID, RINGCENTRAL_OAUTH_CLIENT_SECRET, RINGCENTRAL_OAUTH_STATE_SECRET, and RINGCENTRAL_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
