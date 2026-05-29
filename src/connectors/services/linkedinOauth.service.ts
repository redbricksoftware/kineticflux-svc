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
  nonce: string;
  expiresAt: number;
}

interface LinkedinOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface LinkedinUserInfoResponse {
  sub?: string;
  name?: string;
  email?: string;
  [key: string]: unknown;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

/**
 * LinkedIn OAuth2 service (confidential server-side flow, no PKCE).
 *
 * Key facts:
 *   - Authorization URL: https://www.linkedin.com/oauth/v2/authorization
 *   - Token URL: https://www.linkedin.com/oauth/v2/accessToken
 *   - Token exchange uses HTTP Basic auth (Authorization: Basic base64(client_id:client_secret))
 *     with form-urlencoded body. LinkedIn accepts both Basic auth and body-based credentials;
 *     we use Basic to match other OAuth services in this codebase.
 *   - After token exchange, call GET https://api.linkedin.com/v2/userinfo (OIDC userinfo).
 *     The `sub` field is the member URN (e.g. `urn:li:person:abc123`); strip the prefix
 *     `urn:li:person:` to get the bare personId.
 *   - Access tokens: ~60-day lifetime for standard sign-in OAuth2. NO refresh token issued
 *     by default. Marketing Developer Platform (MDP) partners receive refresh tokens.
 *     refreshToken is optional in the credential shape.
 *   - personId is persisted on ConnectorInstance.metadata; accessToken (+optional refreshToken)
 *     in SecretRef JSON.
 *   - Single-use state in Redis at kf:oauth:linkedin:state:{nonce}.
 *
 * Default scopes: openid profile email w_member_social
 *   - openid, profile, email: OIDC scopes for /v2/userinfo
 *   - w_member_social: allows creating posts via /rest/posts
 *
 * Env vars required:
 *   LINKEDIN_OAUTH_CLIENT_ID      — OAuth app client ID from LinkedIn Developer Portal
 *   LINKEDIN_OAUTH_CLIENT_SECRET  — OAuth app client secret
 *   LINKEDIN_OAUTH_STATE_SECRET   — HMAC key for signing state tokens
 *   LINKEDIN_OAUTH_REDIRECT_URI   — Registered redirect URI (must match exactly in LinkedIn app)
 *
 * State redis key: `kf:oauth:linkedin:state:<nonce>` (single-use enforcement).
 *
 * NOTE (v1): The runner re-resolves credentials from svc on each run — it does NOT
 * automatically refresh the access token between runs. Re-connection through the
 * OAuth modal is the recovery path if the access token expires or is revoked.
 * Token refresh support is a v2 concern (and is only relevant for MDP partners who
 * receive refresh tokens).
 */
@Injectable()
export class LinkedinOauthService {
  private readonly logger = new Logger(LinkedinOauthService.name);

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
   * Returns true when the deployment has the required LinkedIn OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with LinkedIn" button.
   */
  isConfigured(): boolean {
    return Boolean(
      this.envOr('LINKEDIN_OAUTH_CLIENT_ID') &&
        this.envOr('LINKEDIN_OAUTH_CLIENT_SECRET') &&
        this.envOr('LINKEDIN_OAUTH_STATE_SECRET') &&
        this.envOr('LINKEDIN_OAUTH_REDIRECT_URI'),
    );
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the LinkedIn authorize URL.
   * Default scopes: openid profile email w_member_social.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.envOr('LINKEDIN_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('LINKEDIN_OAUTH_REDIRECT_URI')!,
      // Default scopes — hard-coded, NOT accepted from request body (security boundary).
      // openid+profile+email: OIDC for /v2/userinfo; w_member_social: post creation.
      scope: 'openid profile email w_member_social',
      state,
    });
    return `https://www.linkedin.com/oauth/v2/authorization?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by LinkedIn, exchanges the code at
   * https://www.linkedin.com/oauth/v2/accessToken (HTTP Basic client auth),
   * fetches member identity from GET /v2/userinfo, strips the URN prefix to
   * extract personId, then creates a SecretRef + ConnectorInstance.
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
        code: 'LINKEDIN_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'LinkedIn rejected the OAuth code.',
      });
    }

    // Fetch member identity from OIDC userinfo endpoint.
    const personId = await this.fetchPersonId(tokens.access_token);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'linkedin' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps LinkedIn at startup.
      throw new BadRequestException({ code: 'LINKEDIN_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying accessToken (+ optional refreshToken).
    // Standard sign-in does not issue refresh tokens; MDP partners may receive one.
    const secretValue: Record<string, string> = { accessToken: tokens.access_token };
    if (tokens.refresh_token) {
      secretValue.refreshToken = tokens.refresh_token;
    }
    const secretName = `LinkedIn OAuth — ${personId}`;
    const secret = await this.secretRefService.create(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify(secretValue),
      },
      payload.userId,
    );

    // 2) ConnectorInstance bound to the SecretRef.
    // personId is non-sensitive and stored on metadata so the resolver can
    // construct the author URN without re-fetching /v2/userinfo on each run.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `LinkedIn — ${personId}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.LINKEDIN_OAUTH2,
      enabled: true,
      metadata: {
        personId,
        grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean),
        hasRefreshToken: Boolean(tokens.refresh_token),
      },
    });
    const saved = await this.instanceWrite.save(instance);

    await this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'linkedin-oauth',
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
    const claim = await this.redis.set(`kf:oauth:linkedin:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }

    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('LINKEDIN_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── LinkedIn API helpers ────────────────────────────────────────────────

  /**
   * Exchange an authorization code for tokens using LinkedIn's token endpoint.
   *
   * LinkedIn accepts both HTTP Basic auth (Authorization: Basic base64(client_id:client_secret))
   * and body-based credentials (client_id + client_secret in the form body). We use HTTP Basic
   * to match the pattern used by other OAuth services (Xero, QuickBooks, Jira) in this codebase.
   * If LinkedIn ever deprecates Basic auth on this endpoint, switch to body params and update
   * this comment.
   */
  private async exchangeCode(code: string): Promise<LinkedinOAuthTokenResponse> {
    const clientId = this.envOr('LINKEDIN_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('LINKEDIN_OAUTH_CLIENT_SECRET')!;
    const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.envOr('LINKEDIN_OAUTH_REDIRECT_URI')!,
    });

    const resp = await fetch('https://www.linkedin.com/oauth/v2/accessToken', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicAuth}`,
      },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`LinkedIn /oauth/v2/accessToken returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'LINKEDIN_OAUTH_EXCHANGE_FAILED',
        message: `LinkedIn token endpoint returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as LinkedinOAuthTokenResponse;
  }

  /**
   * Fetch the member's personId from the OIDC userinfo endpoint.
   *
   * The `sub` field in the userinfo response is the LinkedIn member URN, e.g.
   * `urn:li:person:abc123XYZ`. We strip the `urn:li:person:` prefix to extract
   * the bare personId (e.g. `abc123XYZ`). The full URN is reconstructed at
   * runtime as `urn:li:person:${personId}` when making API calls.
   *
   * Fails with LINKEDIN_OAUTH_NO_PERSON_ID if userinfo returns no `sub`.
   */
  private async fetchPersonId(accessToken: string): Promise<string> {
    const resp = await fetch('https://api.linkedin.com/v2/userinfo', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
      },
    });

    if (!resp.ok) {
      this.logger.warn(`LinkedIn /v2/userinfo returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'LINKEDIN_OAUTH_USERINFO_FAILED',
        message: `Unable to fetch LinkedIn userinfo: HTTP ${resp.status}`,
      });
    }

    const userinfo = (await resp.json()) as LinkedinUserInfoResponse;
    const sub = userinfo.sub;

    if (!sub || typeof sub !== 'string') {
      throw new BadRequestException({
        code: 'LINKEDIN_OAUTH_NO_PERSON_ID',
        message: 'LinkedIn /v2/userinfo did not return a sub (member URN).',
      });
    }

    // Strip the urn:li:person: prefix to get the bare personId.
    const URN_PREFIX = 'urn:li:person:';
    const personId = sub.startsWith(URN_PREFIX) ? sub.slice(URN_PREFIX.length) : sub;

    if (!personId) {
      throw new BadRequestException({
        code: 'LINKEDIN_OAUTH_NO_PERSON_ID',
        message: `LinkedIn returned an empty personId from sub="${sub}".`,
      });
    }

    return personId;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'LINKEDIN_OAUTH_NOT_CONFIGURED',
        message:
          'This deployment has not configured LinkedIn OAuth. Set LINKEDIN_OAUTH_CLIENT_ID, LINKEDIN_OAUTH_CLIENT_SECRET, LINKEDIN_OAUTH_STATE_SECRET, and LINKEDIN_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
