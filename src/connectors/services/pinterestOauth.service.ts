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

interface StatePayload {
  organizationId: string;
  userId: string;
  connectorInstanceId?: string;
  nonce: string;
  expiresAt: number;
}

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

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

/**
 * Pinterest OAuth2 service (confidential server-side flow, no PKCE).
 *
 * Key facts:
 *   - Authorization URL: https://www.pinterest.com/oauth/
 *   - Token URL: https://api.pinterest.com/v5/oauth/token
 *   - Token exchange uses HTTP Basic auth (Authorization: Basic base64(client_id:client_secret))
 *     with form-urlencoded body. Includes `continuous_refresh=true` so the refresh token
 *     rolls forward indefinitely while in use (without this flag, refresh tokens expire in
 *     60 days).
 *   - After token exchange, call GET https://api.pinterest.com/v5/user_account with
 *     Bearer {accessToken}. Returns { username, account_type, ... }.
 *     QUIRK: Pinterest does NOT return a stable numeric user id. `username` is the only
 *     identifier and CAN CHANGE if the user renames their Pinterest account. Store username
 *     as a display hint; do NOT use it as a stable foreign key.
 *   - Default scopes (comma-delimited per Pinterest spec — NOT space-delimited):
 *     user_accounts:read,boards:read,boards:write,pins:read,pins:write
 *   - username is persisted on ConnectorInstance.metadata (non-secret).
 *   - accessToken and refreshToken live in Vault via SecretRef.
 *   - Access tokens: ~30 days. Refresh tokens: ~1 year (rolling with continuous_refresh=true).
 *   - Single-use state in Redis at kf:oauth:pinterest:state:{nonce}.
 *
 * Env vars required:
 *   PINTEREST_OAUTH_CLIENT_ID      — OAuth app client ID from Pinterest Developer portal
 *   PINTEREST_OAUTH_CLIENT_SECRET  — OAuth app client secret
 *   PINTEREST_OAUTH_STATE_SECRET   — HMAC key for signing state tokens
 *   PINTEREST_OAUTH_REDIRECT_URI   — Registered redirect URI (must match exactly in Pinterest app)
 *
 * NOTE (v1): The runner re-resolves credentials from svc on each run — it does NOT
 * automatically refresh the access token between runs. Re-connection through the OAuth
 * modal is the recovery path if the access token expires or is revoked. Token refresh
 * support is a v2 concern.
 */
@Injectable()
export class PinterestOauthService {
  private readonly logger = new Logger(PinterestOauthService.name);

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

  /**
   * Returns true when the deployment has the required Pinterest OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Pinterest" button.
   */
  isConfigured(): boolean {
    return Boolean(
      this.envOr('PINTEREST_OAUTH_CLIENT_ID') &&
        this.envOr('PINTEREST_OAUTH_CLIENT_SECRET') &&
        this.envOr('PINTEREST_OAUTH_STATE_SECRET') &&
        this.envOr('PINTEREST_OAUTH_REDIRECT_URI'),
    );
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
      throw new BadRequestException({
        code: 'PINTEREST_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'Pinterest rejected the OAuth code.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'PINTEREST_OAUTH_NO_REFRESH_TOKEN',
        message: 'Pinterest did not return a refresh token. Ensure continuous_refresh=true was sent.',
      });
    }

    // Fetch account identity from /v5/user_account.
    const username = await this.fetchUsername(tokens.access_token);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'pinterest' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Pinterest at startup.
      throw new BadRequestException({ code: 'PINTEREST_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying accessToken + refreshToken.
    const secretValue = JSON.stringify({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
    });
    const secretName = `Pinterest OAuth — ${username}`;
    const secret = await this.secretRefService.create(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: secretValue,
      },
      payload.userId,
    );

    // 2) ConnectorInstance bound to the SecretRef.
    // username is non-sensitive; stored on metadata. QUIRK: username CAN CHANGE if
    // the user renames their Pinterest account — treat as display hint only.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Pinterest — ${username}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.PINTEREST_OAUTH2,
      enabled: true,
      metadata: {
        username,
        grantedScopes: (tokens.scope ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      },
    });
    const saved = await this.instanceWrite.save(instance);

    await this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'pinterest-oauth',
    });

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintState(input: { organizationId: string; userId: string; connectorInstanceId?: string }): string {
    const payload: StatePayload = {
      organizationId: input.organizationId,
      userId: input.userId,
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
      typeof payload.expiresAt !== 'number' ||
      typeof payload.nonce !== 'string' ||
      !payload.nonce
    ) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload incomplete' });
    }
    if (payload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    // Single-use state enforcement: claim the nonce in Redis (NX = only if not exists).
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(
      `kf:oauth:pinterest:state:${payload.nonce}`,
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
    return createHmac('sha256', this.envOr('PINTEREST_OAUTH_STATE_SECRET')!).update(input).digest('hex');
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

    const resp = await fetch('https://api.pinterest.com/v5/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicAuth}`,
      },
      body: body.toString(),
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
  private async fetchUsername(accessToken: string): Promise<string> {
    const resp = await fetch('https://api.pinterest.com/v5/user_account', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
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

    return username;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'PINTEREST_OAUTH_NOT_CONFIGURED',
        message:
          'This deployment has not configured Pinterest OAuth. Set PINTEREST_OAUTH_CLIENT_ID, PINTEREST_OAUTH_CLIENT_SECRET, PINTEREST_OAUTH_STATE_SECRET, and PINTEREST_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
