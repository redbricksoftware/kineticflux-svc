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

interface QuickbooksOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  x_refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

/**
 * QuickBooks Online (Intuit) OAuth2 service — confidential server-side flow.
 *
 * Key differences from Jira OAuth (which is auth.atlassian.com):
 *   - QuickBooks uses appcenter.intuit.com/connect/oauth2 for authorize
 *   - Token endpoint: oauth.platform.intuit.com/oauth2/v1/tokens/bearer
 *     Uses HTTP Basic auth (base64(client_id:client_secret) in Authorization
 *     header, NOT body params — required by Intuit spec).
 *   - Callback returns `code`, `state`, AND `realmId` (the company ID).
 *     realmId is validated (/^[0-9]{6,20}$/) before storing.
 *   - No accessible-resources lookup — realmId comes from the callback query.
 *   - realmId stored on ConnectorInstance.metadata (non-sensitive, used by
 *     the runner to build the per-company API URL on each call).
 *   - accessToken + refreshToken stored in the SecretRef Vault payload.
 *   - Access tokens expire in ~1 hour; refresh tokens expire in ~100 days
 *     (rolling — each refresh issues a new refresh token, previous one
 *     is invalidated after ~24h).
 *
 * Scopes: com.intuit.quickbooks.accounting
 *
 * Env vars required:
 *   QUICKBOOKS_OAUTH_CLIENT_ID      — Intuit app client ID from developer.intuit.com
 *   QUICKBOOKS_OAUTH_CLIENT_SECRET  — Intuit app client secret
 *   QUICKBOOKS_OAUTH_STATE_SECRET   — HMAC key for signing state tokens
 *   QUICKBOOKS_OAUTH_REDIRECT_URI   — Registered redirect URI (must match Intuit app config)
 *
 * State redis key: `kf:oauth:quickbooks:state:<nonce>` (single-use enforcement).
 *
 * NOTE (v1): The runner re-resolves credentials from svc on each run — it does NOT
 * automatically refresh the access token between runs. Re-connection through the
 * OAuth modal is the recovery path if the access token expires. Refresh token
 * rotation is a v2 concern.
 */
@Injectable()
export class QuickbooksOauthService {
  private readonly logger = new Logger(QuickbooksOauthService.name);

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
   * Returns true when the deployment has the required QuickBooks OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with QuickBooks" button.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('QUICKBOOKS_OAUTH_CLIENT_ID') && this.envOr('QUICKBOOKS_OAUTH_CLIENT_SECRET') && this.envOr('QUICKBOOKS_OAUTH_STATE_SECRET') && this.envOr('QUICKBOOKS_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the QuickBooks authorize URL.
   * QuickBooks uses a single global auth endpoint (appcenter.intuit.com) — no
   * subdomain is needed in the start body.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const params = new URLSearchParams({
      client_id: this.envOr('QUICKBOOKS_OAUTH_CLIENT_ID')!,
      scope: 'com.intuit.quickbooks.accounting',
      redirect_uri: this.envOr('QUICKBOOKS_OAUTH_REDIRECT_URI')!,
      response_type: 'code',
      state,
      prompt: 'consent',
    });
    return `https://appcenter.intuit.com/connect/oauth2?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Intuit, exchanges the code at
   * https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer (HTTP Basic auth),
   * then creates a SecretRef + ConnectorInstance.
   *
   * Intuit passes `realmId` (the company ID) as a callback query param alongside
   * `code` and `state`. Unlike Jira, there is no accessible-resources call — the
   * realmId comes from the callback directly.
   *
   * Returns the new instance id so the callback HTML can postMessage it back
   * to the opener window then closes itself.
   */
  async completeCallback(code: string, state: string, realmId: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    // Validate realmId format before any DB or Vault operations.
    // realmId is embedded in API URLs — validate it to prevent SSRF via a
    // crafted realmId value. The digit-only regex is the same one the runner
    // uses in _shared.ts.
    if (!/^[0-9]{6,20}$/.test(realmId)) {
      throw new BadRequestException({
        code: 'QUICKBOOKS_OAUTH_INVALID_REALM_ID',
        message: `Invalid realmId "${realmId}". Must be 6–20 digits.`,
      });
    }

    const payload = await this.verifyState(state);
    const tokens = await this.exchangeCode(code);

    if (tokens.error || !tokens.access_token) {
      throw new BadRequestException({
        code: 'QUICKBOOKS_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'Intuit rejected the OAuth code.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'QUICKBOOKS_OAUTH_MISSING_REFRESH_TOKEN',
        message: 'Intuit did not return a refresh_token.',
      });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'quickbooks' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps QuickBooks at startup.
      throw new BadRequestException({ code: 'QUICKBOOKS_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying accessToken + refreshToken (both sensitive).
    const secretName = `QuickBooks Online — ${realmId}`;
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
    // realmId is non-sensitive and stored on metadata so the resolver can build
    // the per-company API URL without re-fetching it from Intuit.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `QuickBooks Online — ${realmId}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.QUICKBOOKS_OAUTH2,
      enabled: true,
      metadata: {
        realmId,
      },
    });
    const saved = await this.instanceWrite.save(instance);

    this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'quickbooks-oauth',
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
    const claim = await this.redis.set(`kf:oauth:quickbooks:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }

    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('QUICKBOOKS_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── Intuit API helpers ───────────────────────────────────────────────────

  /**
   * Exchange an authorization code for tokens using the Intuit token endpoint.
   *
   * Intuit requires HTTP Basic auth (base64(client_id:client_secret) in the
   * Authorization header) for confidential clients — credentials MUST NOT be
   * sent in the request body. This is the primary difference from Jira's token
   * endpoint which accepts body params.
   *
   * Reference: https://developer.intuit.com/app/developer/qbo/docs/develop/authentication-and-authorization/oauth-2.0
   */
  private async exchangeCode(code: string): Promise<QuickbooksOAuthTokenResponse> {
    const clientId = this.envOr('QUICKBOOKS_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('QUICKBOOKS_OAUTH_CLIENT_SECRET')!;
    const basicCredential = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.envOr('QUICKBOOKS_OAUTH_REDIRECT_URI')!,
    });

    const resp = await fetch('https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicCredential}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`Intuit /oauth2/v1/tokens/bearer returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'QUICKBOOKS_OAUTH_EXCHANGE_FAILED',
        message: `Intuit returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as QuickbooksOAuthTokenResponse;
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
        code: 'QUICKBOOKS_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured QuickBooks OAuth. Set QUICKBOOKS_OAUTH_CLIENT_ID, ' + 'QUICKBOOKS_OAUTH_CLIENT_SECRET, QUICKBOOKS_OAUTH_STATE_SECRET, and QUICKBOOKS_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
