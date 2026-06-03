import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

interface StatePayload {
  organizationId: string;
  userId: string;
  nonce: string;
  expiresAt: number;
}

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

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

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
export class ZoomOauthService {
  private readonly logger = new Logger(ZoomOauthService.name);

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
    private readonly config: ConfigService,
  ) {}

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
      throw new BadRequestException({
        code: 'ZOOM_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'Zoom rejected the OAuth code.',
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
    const secret = await this.secretRefService.create(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token }),
      },
      payload.userId,
    );

    // 2) ConnectorInstance bound to the SecretRef.
    // userId and accountId are non-sensitive and stored on metadata so the resolver can
    // route /users/me-pattern endpoints correctly without re-fetching.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Zoom — ${userId}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.ZOOM_OAUTH2,
      enabled: true,
      metadata: {
        userId,
        accountId,
        grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean),
      },
    });
    const saved = await this.instanceWrite.save(instance);

    this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'zoom-oauth',
    });

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintState(input: { organizationId: string; userId: string }): string {
    const payload: StatePayload = {
      organizationId: input.organizationId,
      userId: input.userId,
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

    if (!payload?.organizationId || !payload?.userId || typeof payload.expiresAt !== 'number' || typeof payload.nonce !== 'string' || !payload.nonce) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload incomplete' });
    }
    if (payload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    // Single-use state enforcement: claim the nonce in Redis (NX = only if not exists).
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:zoom:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }

    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('ZOOM_OAUTH_STATE_SECRET')!).update(input).digest('hex');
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

  private envOr(name: string): string | undefined {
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
