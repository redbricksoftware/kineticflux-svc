import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';

interface AirtableOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

// TTL for the PKCE code_verifier Redis entry — kept in lock-step with the
// signed-state TTL in AuthCodeOauthBaseService (AUTH_CODE_OAUTH_STATE_TTL_MS).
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
export class AirtableOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'airtable';
  protected readonly stateSecretEnvVar = 'AIRTABLE_OAUTH_STATE_SECRET';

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
    const state = this.mintPkceState({ organizationId, userId, nonce });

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
      // Log the full IdP response server-side; never relay error_description to the browser (XC-oauth-F2).
      this.logger.warn('Airtable OAuth token exchange failed', { error: tokens.error, missingRefreshToken: !tokens.refresh_token });
      throw new BadRequestException({
        code: 'AIRTABLE_OAUTH_EXCHANGE_FAILED',
        message: 'Airtable OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'airtable' } });
    if (!connector) {
      throw new BadRequestException({ code: 'AIRTABLE_CONNECTOR_NOT_SEEDED' });
    }

    // SecretRef carrying both OAuth tokens.
    // reissueActive (not create): secretName is CONSTANT per org, so a reconnect
    // must retire the prior active ref + insert the new one atomically or
    // UQ_secret_refs_org_name 500s the reconnect (SVC-BUG-244).
    const secretName = `Airtable OAuth — ${payload.organizationId.slice(0, 8)}`;
    const secret = await this.secretRefService.reissueActive(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token }),
      },
      payload.userId,
    );

    // Upsert ConnectorInstance. The instance name is CONSTANT per org
    // (`Airtable — OAuth2`), so detect an existing instance for (org, connector,
    // name) and update it in place — an unconditional INSERT collides on
    // UQ_connector_instances_org_name (organizationId, name) on reconnect
    // (SVC-BUG-245).
    const instanceName = `Airtable — OAuth2`;
    const newMetadata = {
      grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean),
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
        source: 'airtable-oauth',
      });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.AIRTABLE_OAUTH2,
        enabled: true,
        metadata: newMetadata,
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: 'airtable-oauth',
      });
    }

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  /**
   * Airtable mandates PKCE, so the same random `nonce` keys BOTH the signed
   * state AND the Redis-stored code_verifier — binding the verifier to the
   * signed state. The nonce is therefore generated in `buildAuthorizeUrl` and
   * threaded in here (rather than minted inside), via the base
   * `makeBaseStatePayload` external-nonce path + `signState`.
   */
  private mintPkceState(input: { organizationId: string; userId: string; nonce: string }): string {
    return this.signState(this.makeBaseStatePayload(input.organizationId, input.userId, input.nonce));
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
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`Airtable /oauth2/v1/token returned HTTP ${resp.status}`);
      throw new BadRequestException({ code: 'AIRTABLE_OAUTH_EXCHANGE_FAILED', message: `Airtable returned HTTP ${resp.status}` });
    }
    return (await resp.json()) as AirtableOAuthTokenResponse;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'AIRTABLE_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Airtable OAuth. Set AIRTABLE_OAUTH_CLIENT_ID, AIRTABLE_OAUTH_CLIENT_SECRET, AIRTABLE_OAUTH_STATE_SECRET, and AIRTABLE_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
