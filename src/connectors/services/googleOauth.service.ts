import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { ALL_COMPONENTS } from '@kineticflux/runner';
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

interface GoogleTokenExchangeResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
}

interface GoogleUserinfoResponse {
  email?: string;
  verified_email?: boolean;
  sub?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min
const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://openidconnect.googleapis.com/v1/userinfo';

// Baseline scopes always requested even if no component declares them — these
// are needed to display "you're connected as <email>" in the instance row.
const BASELINE_SCOPES: ReadonlyArray<string> = ['openid', 'email'];

/**
 * Mirrors SlackOauthService for Google. Two ingress paths:
 *
 *   1. **OAuth popup** (default UX) — env-gated by GOOGLE_CLIENT_ID /
 *      GOOGLE_CLIENT_SECRET / GOOGLE_OAUTH_STATE_SECRET /
 *      GOOGLE_OAUTH_REDIRECT_URI. The /start route mints an HMAC-signed
 *      state and returns the authorize URL; the /callback route exchanges
 *      the code, persists a SecretRef + ConnectorInstance, and renders the
 *      postMessage-close HTML.
 *
 *   2. **JSON-paste** (BYO Google Cloud project fallback) — for self-hosted
 *      deployments without a platform OAuth app. `exchangeUserSuppliedRefresh`
 *      runs a one-shot refresh→access exchange against Google's token
 *      endpoint using the user's pasted (client_id, client_secret,
 *      refresh_token) so grantedScopes is captured before persistence. Called
 *      by ConnectorInstanceService.materialiseGoogleOAuth2 during create.
 *
 * Scope superset is computed from the runner's ALL_COMPONENTS — every
 * component whose `static vendor === 'google'` contributes its
 * `static requiredScopes` to the union. This means adding a new Google
 * component (e.g., GoogleSheetsRead) auto-expands the consent screen on the
 * next install without a manual edit here.
 *
 * Spec: docs/superpowers/specs/2026-05-16-connectors-settings-redesign.md §5 Phase 7
 */
@Injectable()
export class GoogleOauthService {
  private readonly logger = new Logger(GoogleOauthService.name);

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
   * Returns true when the deployment has GOOGLE_CLIENT_ID/SECRET +
   * GOOGLE_OAUTH_STATE_SECRET + GOOGLE_OAUTH_REDIRECT_URI set. The web modal
   * polls this to decide whether to show the "Sign in with Google" button
   * (vs. the BYO JSON-paste form fallback).
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('GOOGLE_CLIENT_ID') && this.envOr('GOOGLE_CLIENT_SECRET') && this.envOr('GOOGLE_OAUTH_STATE_SECRET') && this.envOr('GOOGLE_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token + builds the Google authorize URL.
   * Requests the scope superset (baseline + union of every shipped Google
   * component's requiredScopes) so a single consent screen authorizes the
   * full Google surface area. `access_type=offline + prompt=consent` forces
   * a refresh_token to be issued on every connect.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const scopes = this.computeScopeSuperset();
    const params = new URLSearchParams({
      client_id: this.envOr('GOOGLE_CLIENT_ID')!,
      redirect_uri: this.envOr('GOOGLE_OAUTH_REDIRECT_URI')!,
      response_type: 'code',
      scope: scopes.join(' '),
      access_type: 'offline',
      // Force re-consent so Google always returns a refresh_token (otherwise
      // a returning user gets only an access_token, breaking the resolver).
      prompt: 'consent',
      include_granted_scopes: 'true',
      state,
    });
    return `${GOOGLE_AUTHORIZE_URL}?${params.toString()}`;
  }

  /**
   * Verifies the state, exchanges the authorization code for tokens,
   * fetches the user's email for instance naming, persists SecretRef +
   * ConnectorInstance. Returns the new instance id so the callback HTML can
   * postMessage it back to the opener.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string; accountEmail: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const tokens = await this.exchangeCode(code);

    if (tokens.error || !tokens.refresh_token || !tokens.access_token) {
      throw new BadRequestException({
        code: 'GOOGLE_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'Google did not return both refresh_token and access_token. Ensure prompt=consent and access_type=offline are honored.',
      });
    }

    const accountEmail = await this.fetchUserEmail(tokens.access_token);
    const grantedScopes = (tokens.scope ?? '').split(/\s+/).filter(Boolean);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'google' } });
    if (!connector) {
      throw new BadRequestException({ code: 'GOOGLE_CONNECTOR_NOT_SEEDED' });
    }

    // SecretRef carries the vault-resident half of the Google envelope.
    // Naming includes the email so a re-connect of the same account produces
    // a recognizable (and unique-per-account) ref name.
    //
    // Envelope split:
    //   vault    → refreshToken (the only secret platform-OAuth needs at
    //              refresh time)
    //   metadata → googleAccountEmail, grantedScopes (display + the
    //              `requiredScopes ⊆ grantedScopes` runtime check, both
    //              readable without a Vault round-trip)
    //
    // clientId + clientSecret intentionally omitted: platform-OAuth instances
    // refresh with the deployment-wide GOOGLE_CLIENT_ID/SECRET env, which is
    // already the client_id Google bound this refresh_token to.
    //
    // accessToken + accessTokenExpiresAt intentionally omitted:
    // `toGoogleSdkCredentials` in the runner refreshes from `refreshToken`
    // on every call, so caching them here would be dead code.
    const credsJson = {
      refreshToken: tokens.refresh_token,
    };
    const secretName = `Google OAuth — ${accountEmail}`;
    const secret = await this.secretRefService.create(payload.organizationId, { name: secretName, kind: SecretKindENUM.GENERIC, value: JSON.stringify(credsJson) }, payload.userId);

    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Google — ${accountEmail}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.GOOGLE_OAUTH2,
      enabled: true,
      metadata: {
        googleAccountEmail: accountEmail,
        grantedScopes,
      },
    });
    const saved = await this.instanceWrite.save(instance);

    this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'google-oauth',
    });

    return { connectorInstanceId: saved.connectorInstanceId, accountEmail };
  }

  /**
   * JSON-paste fallback path: user supplies (client_id, client_secret,
   * refresh_token) from their own Google Cloud project. We perform a one-shot
   * refresh→access exchange so we capture grantedScopes before persisting.
   *
   * Called by `ConnectorInstanceService.materialiseGoogleOAuth2` during the
   * create-path that flows through `POST /organizations/:orgId/connectors`.
   */
  async exchangeUserSuppliedRefresh(input: { clientId: string; clientSecret: string; refreshToken: string }): Promise<{
    refreshToken: string;
    clientId: string;
    clientSecret: string;
    grantedScopes: string[];
    accountEmail: string;
  }> {
    const body = new URLSearchParams({
      client_id: input.clientId,
      client_secret: input.clientSecret,
      refresh_token: input.refreshToken,
      grant_type: 'refresh_token',
    });
    const resp = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new BadRequestException({
        code: 'GOOGLE_OAUTH_REFRESH_FAILED',
        message: `Google returned HTTP ${resp.status} during refresh-token exchange${text ? `: ${text.slice(0, 200)}` : ''}`,
      });
    }

    const json = (await resp.json()) as GoogleTokenExchangeResponse;
    if (json.error || !json.access_token) {
      throw new BadRequestException({
        code: 'GOOGLE_OAUTH_REFRESH_FAILED',
        message: json.error_description ?? json.error ?? 'Google rejected the refresh_token.',
      });
    }

    const accountEmail = await this.fetchUserEmail(json.access_token);
    const grantedScopes = (json.scope ?? '').split(/\s+/).filter(Boolean);

    return {
      // The user-supplied refresh token is what we persist — Google does NOT
      // rotate it during a refresh exchange unless explicitly configured to.
      refreshToken: input.refreshToken,
      // BYO clientId/secret are echoed back so the caller persists them
      // alongside the refresh token. The runner needs them to mint future
      // access tokens — the platform GOOGLE_CLIENT_ID env binds to a
      // different Google project and Google would reject refresh attempts
      // against a refresh_token issued by a different client_id.
      clientId: input.clientId,
      clientSecret: input.clientSecret,
      grantedScopes,
      accountEmail,
    };
  }

  /**
   * Compute the union of every shipped Google component's `requiredScopes`,
   * plus the baseline openid/email pair needed for the userinfo lookup.
   *
   * Exposed for tests + the controller-level deployment-config probe.
   */
  computeScopeSuperset(): string[] {
    const all = new Set<string>(BASELINE_SCOPES);
    for (const C of ALL_COMPONENTS) {
      if (C.vendor !== 'google') continue;
      for (const s of C.requiredScopes ?? []) all.add(s);
    }
    return [...all].sort();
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
      // nonce MUST be a non-empty string — it keys the single-use Redis claim
      // below. Without this guard a missing/non-string nonce would build the
      // key `kf:oauth:google:state:undefined`, collapsing every such request
      // onto one shared claim slot (mirror airtable/shopify which already guard).
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload incomplete' });
    }
    if (payload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    // SECURITY (audit 2026-05-21 svc-Vuln-4): single-use state enforcement.
    // HMAC + expiry alone allow replay within the 10-min TTL — practical risk
    // is duplicate SecretRef + ConnectorInstance creation on a re-fired
    // callback. Atomically claim the nonce with SET NX EX; the *first*
    // successful verify wins, and any subsequent presentation of the same
    // state token is rejected. TTL set to STATE_TTL_MS so the dedupe entry
    // outlives any state token signed with this nonce.
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:google:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }
    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('GOOGLE_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── Google API helpers ───────────────────────────────────────────────────

  private async exchangeCode(code: string): Promise<GoogleTokenExchangeResponse> {
    const body = new URLSearchParams({
      code,
      client_id: this.envOr('GOOGLE_CLIENT_ID')!,
      client_secret: this.envOr('GOOGLE_CLIENT_SECRET')!,
      redirect_uri: this.envOr('GOOGLE_OAUTH_REDIRECT_URI')!,
      grant_type: 'authorization_code',
    });

    const resp = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      this.logger.warn(`Google token exchange returned HTTP ${resp.status}: ${text.slice(0, 200)}`);
      throw new BadRequestException({
        code: 'GOOGLE_OAUTH_EXCHANGE_FAILED',
        message: `Google returned HTTP ${resp.status}`,
      });
    }
    return (await resp.json()) as GoogleTokenExchangeResponse;
  }

  private async fetchUserEmail(accessToken: string): Promise<string> {
    const resp = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!resp.ok) {
      // Non-fatal — fall back to "unknown" so the instance is still created.
      // The user can rename in Settings → Connectors.
      this.logger.warn(`Google userinfo returned HTTP ${resp.status} — using "unknown account"`);
      return 'unknown account';
    }
    const data = (await resp.json()) as GoogleUserinfoResponse;
    return data.email && data.email.length > 0 ? data.email : 'unknown account';
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'GOOGLE_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Google OAuth. See docs/deployment/google-oauth-setup.md.',
      });
    }
  }
}
