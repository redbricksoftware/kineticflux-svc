import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { LinearClient } from '@linear/sdk';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';

interface StatePayload {
  organizationId: string;
  userId: string;
  nonce: string;
  expiresAt: number;
}

interface LinearOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

/**
 * Linear OAuth2 service.
 *
 * Key differences from Notion OAuth:
 *
 * - Token exchange uses client_id + client_secret in the form body (NOT
 *   Basic auth). Linear does not use HTTP Basic auth for token exchange.
 * - Scopes are comma-separated (NOT space-separated).
 * - HAS refresh tokens — access tokens expire (~10 min). Both tokens are
 *   stored in the Vault envelope: { accessToken, refreshToken }.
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
export class LinearOauthService {
  private readonly logger = new Logger(LinearOauthService.name);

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
   * Returns true when the deployment has the required Linear OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Linear"
   * button. See the Jira pattern for the deployment-gate rationale.
   */
  isConfigured(): boolean {
    return Boolean(
      this.envOr('LINEAR_OAUTH_CLIENT_ID') &&
        this.envOr('LINEAR_OAUTH_CLIENT_SECRET') &&
        this.envOr('LINEAR_OAUTH_STATE_SECRET') &&
        this.envOr('LINEAR_OAUTH_REDIRECT_URI'),
    );
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the Linear authorize URL.
   * Linear uses a single global auth endpoint — no subdomain required.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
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
      throw new BadRequestException({
        code: 'LINEAR_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'Linear rejected the OAuth code.',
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

    // Resolve the workspace name for the instance label via the Linear SDK.
    let workspaceName = 'Linear workspace';
    try {
      const client = new LinearClient({ accessToken: tokens.access_token });
      const org = await client.organization;
      if (org?.name) {
        workspaceName = org.name;
      }
    } catch (err) {
      // Non-fatal — use fallback label. The connector instance is still created.
      this.logger.warn(`LinearOauthService: failed to fetch organization name: ${(err as Error).message}`);
    }

    // 1) SecretRef carrying the OAuth tokens. Both tokens are stored so the
    //    runner can refresh access tokens when they expire.
    const secretName = `Linear OAuth — ${workspaceName}`;
    const secret = await this.secretRefService.create(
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

    // 2) ConnectorInstance bound to the SecretRef.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Linear — ${workspaceName}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2,
      enabled: true,
      metadata: {
        workspaceName,
      },
    });
    const saved = await this.instanceWrite.save(instance);

    await this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'linear-oauth',
    });

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintState(input: { organizationId: string; userId: string }): string {
    const statePayload: StatePayload = {
      organizationId: input.organizationId,
      userId: input.userId,
      nonce: randomBytes(16).toString('hex'),
      expiresAt: Date.now() + STATE_TTL_MS,
    };
    const body = Buffer.from(JSON.stringify(statePayload)).toString('base64url');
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

    let statePayload: StatePayload;
    try {
      statePayload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as StatePayload;
    } catch {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload unparseable' });
    }

    if (!statePayload?.organizationId || !statePayload?.userId || typeof statePayload.expiresAt !== 'number' || typeof statePayload.nonce !== 'string' || !statePayload.nonce) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload incomplete' });
    }
    if (statePayload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    // Single-use state enforcement: claim the nonce in Redis (NX = only if not exists).
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:linear:state:${statePayload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }

    return statePayload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('LINEAR_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── Linear API helpers ───────────────────────────────────────────────────

  /**
   * Exchange an authorization code for an access token using Linear's
   * token endpoint.
   *
   * IMPORTANT: Linear requires the client credentials in the request body
   * (client_id and client_secret as form fields), NOT in an HTTP Basic auth
   * header. This is the key difference from Notion.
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

    const resp = await fetch('https://api.linear.app/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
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

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'LINEAR_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Linear OAuth. Set LINEAR_OAUTH_CLIENT_ID, LINEAR_OAUTH_CLIENT_SECRET, LINEAR_OAUTH_STATE_SECRET, and LINEAR_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
