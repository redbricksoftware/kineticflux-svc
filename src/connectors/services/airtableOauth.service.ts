import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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

interface AirtableOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min — matches Google/Zendesk pattern

// Airtable OAuth2 scopes for the platform-wide registration.
// data.records:read + data.records:write covers the 5 action components.
// schema.bases:read is required for the list-records component's base lookup.
const AIRTABLE_OAUTH_SCOPES = 'data.records:read data.records:write schema.bases:read';

/**
 * Handles the Airtable OAuth2 + PKCE handshake.
 *
 * Airtable mandates PKCE for ALL OAuth2 clients (as of 2024), even confidential
 * server-side apps. The code_verifier is generated server-side using
 * randomBytes(32).toString('base64url'), stored in Redis under
 * `kf:oauth:airtable:pkce:<nonce>`, and retrieved in completeCallback().
 *
 * Auth URL:  https://airtable.com/oauth2/v1/authorize
 * Token URL: https://airtable.com/oauth2/v1/token
 *
 * Token exchange uses POST body encoding (not HTTP Basic auth) with:
 *   client_id, client_secret, code, redirect_uri, grant_type, code_verifier
 *
 * Both access_token and refresh_token are stored in Vault as
 * { accessToken, refreshToken }. Airtable rotates the refresh token on each
 * use; callers must store the fresh pair immediately.
 *
 * State token: HMAC-signed payload (same pattern as ZendeskOauthService).
 * Single-use enforcement via Redis NX claim on the nonce.
 *
 * Env vars required:
 *   AIRTABLE_OAUTH_CLIENT_ID
 *   AIRTABLE_OAUTH_CLIENT_SECRET
 *   AIRTABLE_OAUTH_STATE_SECRET   (HMAC key for state signing)
 *   AIRTABLE_OAUTH_REDIRECT_URI
 */
@Injectable()
export class AirtableOauthService {
  private readonly logger = new Logger(AirtableOauthService.name);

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
   * Returns true when the deployment has all required Airtable OAuth env vars.
   * The web modal calls this to decide whether to show the "Connect with
   * Airtable" button.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('AIRTABLE_OAUTH_CLIENT_ID') && this.envOr('AIRTABLE_OAUTH_CLIENT_SECRET') && this.envOr('AIRTABLE_OAUTH_STATE_SECRET') && this.envOr('AIRTABLE_OAUTH_REDIRECT_URI'));
  }

  /**
   * Generates a PKCE code_verifier + code_challenge, mints a fresh HMAC-signed
   * state token, stores both verifier and state nonce in Redis, and returns the
   * Airtable authorize URL.
   *
   * PKCE method: S256 (SHA-256 hash of verifier, base64url-encoded).
   * The code_verifier must be 43–128 chars; randomBytes(32).toString('base64url')
   * is 43 chars (256 bits, well within Airtable's allowed range).
   *
   * SECURITY (sec C2): the verifier is keyed by the SAME random `nonce` that is
   * baked into — and HMAC-signed inside — the `state` token. The Redis SET is
   * AWAITED so the verifier is durably persisted before the authorize URL is
   * handed back; a fire-and-forget write risked the callback racing ahead of
   * persistence (PKCE_EXPIRED) or an unhandled rejection on a Redis hiccup.
   * Because the key derives from the signed-state nonce, only a callback whose
   * state passes HMAC verification can resolve to a verifier — a forged or
   * tampered state cannot be paired with any stored verifier.
   */
  async buildAuthorizeUrl(organizationId: string, userId: string): Promise<string> {
    this.requireConfigured();

    const nonce = randomBytes(16).toString('hex');
    const state = this.mintState({ organizationId, userId, nonce });

    // PKCE verifier and challenge — generated server-side so the secret never
    // leaves the backend. `code_verifier` has 32 random bytes (256 bits).
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');

    // Store the code_verifier in Redis keyed by the signed-state nonce, with the
    // same TTL as the state token. AWAITED so it is persisted before we return
    // (and so a Redis failure surfaces rather than becoming an unhandled
    // rejection). Retrieval in completeCallback uses the nonce embedded in the
    // VERIFIED state payload — binding the verifier to the signed state.
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    await this.redis.set(`kf:oauth:airtable:pkce:${nonce}`, codeVerifier, 'EX', ttlSeconds);

    const params = new URLSearchParams({
      client_id: this.envOr('AIRTABLE_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('AIRTABLE_OAUTH_REDIRECT_URI')!,
      response_type: 'code',
      scope: AIRTABLE_OAUTH_SCOPES,
      state,
      code_challenge_method: 'S256',
      code_challenge: codeChallenge,
    });
    return `https://airtable.com/oauth2/v1/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token, retrieves the stored code_verifier, exchanges
   * the authorization code for access + refresh tokens, creates a SecretRef +
   * ConnectorInstance. Returns the new instance id.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);

    // PKCE binding: the verifier is keyed by the nonce that was HMAC-signed into
    // `state` and just re-verified above. A forged/mismatched state therefore
    // cannot resolve to any stored verifier — the lookup misses and we reject.
    const pkceKey = `kf:oauth:airtable:pkce:${payload.nonce}`;
    const codeVerifier = await this.redis.get(pkceKey);
    if (!codeVerifier) {
      throw new BadRequestException({ code: 'AIRTABLE_OAUTH_PKCE_EXPIRED', message: 'PKCE code_verifier has expired or was already used.' });
    }
    // Delete the verifier immediately after retrieval — single-use. AWAITED so
    // the delete is durable before the exchange proceeds (a fire-and-forget del
    // left a window where the verifier could be replayed, and swallowed Redis
    // failures as unhandled rejections).
    await this.redis.del(pkceKey);

    const tokens = await this.exchangeCode(code, codeVerifier);

    if (tokens.error || !tokens.access_token || !tokens.refresh_token) {
      throw new BadRequestException({
        code: 'AIRTABLE_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'Airtable rejected the OAuth code.',
      });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'airtable' } });
    if (!connector) {
      throw new BadRequestException({ code: 'AIRTABLE_CONNECTOR_NOT_SEEDED' });
    }

    // SecretRef carrying both OAuth tokens.
    const secretName = `Airtable OAuth — ${payload.organizationId.slice(0, 8)}`;
    const secret = await this.secretRefService.create(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token }),
      },
      payload.userId,
    );

    // ConnectorInstance bound to the SecretRef.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Airtable — OAuth2`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2,
      enabled: true,
      metadata: {
        grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean),
      },
    });
    const saved = await this.instanceWrite.save(instance);

    this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'airtable-oauth',
    });

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintState(input: { organizationId: string; userId: string; nonce: string }): string {
    const payload: StatePayload = {
      organizationId: input.organizationId,
      userId: input.userId,
      nonce: input.nonce,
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

    // Single-use enforcement: claim the nonce in Redis with NX.
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:airtable:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }
    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('AIRTABLE_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── Airtable API helpers ──────────────────────────────────────────────────

  private async exchangeCode(code: string, codeVerifier: string): Promise<AirtableOAuthTokenResponse> {
    // Airtable uses POST body encoding (not HTTP Basic) for token exchange.
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: this.envOr('AIRTABLE_OAUTH_CLIENT_ID')!,
      client_secret: this.envOr('AIRTABLE_OAUTH_CLIENT_SECRET')!,
      redirect_uri: this.envOr('AIRTABLE_OAUTH_REDIRECT_URI')!,
      code_verifier: codeVerifier,
    });

    const resp = await fetch('https://airtable.com/oauth2/v1/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`Airtable /oauth2/v1/token returned HTTP ${resp.status}`);
      throw new BadRequestException({ code: 'AIRTABLE_OAUTH_EXCHANGE_FAILED', message: `Airtable returned HTTP ${resp.status}` });
    }
    return (await resp.json()) as AirtableOAuthTokenResponse;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'AIRTABLE_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Airtable OAuth. Set AIRTABLE_OAUTH_CLIENT_ID, AIRTABLE_OAUTH_CLIENT_SECRET, AIRTABLE_OAUTH_STATE_SECRET, and AIRTABLE_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
