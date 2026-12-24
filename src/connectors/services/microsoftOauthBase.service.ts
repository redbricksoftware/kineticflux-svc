import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { reissueOAuthSecretAndUpsertInstance } from './reissueOAuthInstance.util.js';

/**
 * Base state payload carried through the OAuth round-trip. Subclasses can
 * extend this with vendor-specific fields (e.g. Dynamics 365 carries the
 * per-org dataverseUrl since it controls the token audience).
 */
export interface MicrosoftOauthStatePayload {
  organizationId: string;
  userId: string;
  nonce: string;
  expiresAt: number;
  /** The connection to renew. Without it, also in a state of an older svc: the one of whichever account it is. */
  connectorInstanceId?: string;
}

/**
 * Vendor-specific constants supplied by each subclass.
 */
export interface MicrosoftOauthResourceConfig {
  /** Connector vendor slug, e.g. 'm365' / 'power-bi' / 'dynamics365'. */
  readonly vendor: string;
  /** Display name used in ConnectorInstance.name + SecretRef.name. */
  readonly displayName: string;
  /**
   * Vendor discriminator. MUST be vendor-distinct, and dot-free: it is both the
   * Redis nonce key prefix (`kf:oauth:<statePrefix>:state:<nonce>`) AND the
   * vendor bound into the state signature by `hmac`, which is what actually
   * stops a state minted for one resource verifying at another's callback.
   */
  readonly statePrefix: string;
  /** error code on token exchange failure. */
  readonly exchangeFailedErrorCode: string;
  /** error code when no Connector row matches `vendor`. */
  readonly notSeededErrorCode: string;
  /** error code when env vars are missing. */
  readonly notConfiguredErrorCode: string;
}

interface MicrosoftTokenResponse {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000;
const MICROSOFT_TOKEN_BASE = 'https://login.microsoftonline.com';
const MICROSOFT_AUTHORIZE_BASE = 'https://login.microsoftonline.com';

/**
 * Allowlist for the `MICROSOFT_OAUTH_TENANT_ID` value before it is interpolated
 * into the Azure AD authority URL (`login.microsoftonline.com/<tenantId>/...`).
 * Mirrors the host-allowlist guards used for shopify (`shop`) / zendesk
 * (`subdomain`) so a malformed/crafted tenant cannot smuggle path segments or
 * SSRF the authority host. Accepts the well-known aliases plus a GUID or a
 * DNS-style verified-domain tenant (e.g. `contoso.onmicrosoft.com`). No `/`,
 * no `..`, no `%`, no whitespace.
 */
const MICROSOFT_TENANT_ID_RE = /^(?:common|organizations|consumers|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)*)$/i;

/**
 * Abstract base for Microsoft Azure AD OAuth2 services. Houses the shared
 * plumbing (state mint/verify, HMAC, code-for-token exchange, ConnectorInstance
 * + SecretRef persistence). Subclasses provide the vendor-specific bits:
 *
 *   - {@link resource}: vendor + displayName + statePrefix + error codes
 *   - {@link redirectUri}: which env var supplies the callback URL
 *   - {@link buildScope}: the OAuth scope string (static for m365/power-bi,
 *     dynamic per-org for dynamics365)
 *   - {@link getExtraMetadata}: extra fields to persist on ConnectorInstance
 *     (e.g. dataverseUrl for dynamics365)
 *
 * All subclasses share the same Azure AD app registration env vars
 * (MICROSOFT_OAUTH_CLIENT_ID/SECRET/STATE_SECRET) so a single app grants tokens
 * for multiple Microsoft resources via separate consent flows.
 *
 * Generic param S allows subclasses to extend the state payload (Dynamics 365
 * needs dataverseUrl in state because it determines the token audience).
 */
@Injectable()
export abstract class MicrosoftOauthBaseService<S extends MicrosoftOauthStatePayload = MicrosoftOauthStatePayload> {
  protected readonly logger: Logger;

  protected abstract readonly resource: MicrosoftOauthResourceConfig;

  constructor(
    protected readonly connectorRead: Repository<Connector>,
    protected readonly secretRefService: SecretRefService,
    protected readonly events: KFEventEmitterV2,
    protected readonly redis: Redis,
  ) {
    this.logger = new Logger(this.constructor.name);
  }

  /**
   * Returns true when the deployment has the required Microsoft OAuth env vars set.
   * Shared across all subclasses since all read the same env vars.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('MICROSOFT_OAUTH_CLIENT_ID') && this.envOr('MICROSOFT_OAUTH_CLIENT_SECRET') && this.envOr('MICROSOFT_OAUTH_STATE_SECRET') && this.redirectUri());
  }

  // ─── Subclass-supplied hooks ─────────────────────────────────────────────

  /** Returns the redirect URI env value for this vendor. */
  protected abstract redirectUri(): string | undefined;

  /**
   * The OAuth scope string for this vendor. For static scopes (m365, power-bi)
   * this returns a constant; for Dynamics it derives from state.dataverseUrl.
   */
  protected abstract buildScope(state: S): string;

  /**
   * Extra metadata fields to persist on the ConnectorInstance. Subclasses can
   * override to include vendor-specific config (e.g. dataverseUrl). Base impl
   * returns no extras.
   */
  protected getExtraMetadata(_state: S): Record<string, unknown> {
    return {};
  }

  /**
   * Builds the OAuth `state` payload from the start request. Default fills in
   * the base fields; subclasses that need extras (Dynamics → dataverseUrl)
   * override and merge.
   */
  protected makeBaseStatePayload(organizationId: string, userId: string, connectorInstanceId?: string): MicrosoftOauthStatePayload {
    return {
      organizationId,
      userId,
      connectorInstanceId,
      nonce: randomBytes(16).toString('hex'),
      expiresAt: Date.now() + STATE_TTL_MS,
    };
  }

  // ─── Authorize URL ────────────────────────────────────────────────────────

  /**
   * Build the authorize URL for a given (already-constructed) state payload.
   * Subclasses expose a public `buildAuthorizeUrl(...)` with their own
   * signature that internally constructs S and calls this.
   */
  protected buildAuthorizeUrlForState(state: S): string {
    this.requireConfigured();

    const stateToken = this.mintState(state);
    const tenantId = this.resolveTenantId();

    const params = new URLSearchParams({
      client_id: this.envOr('MICROSOFT_OAUTH_CLIENT_ID')!,
      redirect_uri: this.redirectUri()!,
      response_type: 'code',
      scope: this.buildScope(state),
      state: stateToken,
      response_mode: 'query',
    });

    return `${MICROSOFT_AUTHORIZE_BASE}/${encodeURIComponent(tenantId)}/oauth2/v2.0/authorize?${params.toString()}`;
  }

  // ─── Callback ─────────────────────────────────────────────────────────────

  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const tenantId = this.resolveTenantId();
    const scope = this.buildScope(payload);
    const tokens = await this.exchangeCode(code, tenantId, scope);

    if (tokens.error || !tokens.access_token || !tokens.refresh_token) {
      // Log the full IdP response server-side; never relay error_description to the browser (XC-oauth-F2).
      this.logger.warn('Microsoft OAuth token exchange failed', { error: tokens.error, vendor: this.resource.vendor });
      throw new BadRequestException({
        code: this.resource.exchangeFailedErrorCode,
        message: 'Microsoft OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: this.resource.vendor } });
    if (!connector) {
      throw new BadRequestException({ code: this.resource.notSeededErrorCode });
    }

    const clientId = this.envOr('MICROSOFT_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('MICROSOFT_OAUTH_CLIENT_SECRET')!;

    const vaultPayload = {
      clientSecret,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
    };

    // Reissue the OAuth SecretRef + repoint the ConnectorInstance in ONE txn so a
    // repoint failure can't strand the instance on the now-inactive old secret
    // (SVC-BUG-244 WS-E follow-up). The id of the account decides which
    // instance is updated, never a name.
    const metadata: Record<string, unknown> = {
      tenantId,
      clientId,
      grantedScopes: tokens.scope ?? scope,
      ...this.getExtraMetadata(payload),
    };
    const accountId = this.accountId(tokens.id_token, payload);
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: accountId },
        secretName: `${this.resource.displayName} OAuth — ${accountId}`,
        secretValue: JSON.stringify(vaultPayload),
        instanceName: this.resource.displayName,
        authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
        metadata,
        eventSource: `${this.resource.statePrefix}-oauth`,
      },
    );

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  /**
   * The account the user signed in with: `sub` never changes, is never reused and needs
   * no more than the `openid` scope. The id_token came straight from the token endpoint
   * over TLS, so its signature needs no check (OpenID Connect Core 3.1.3.7).
   * https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference
   */
  protected accountId(idToken: string | undefined, _state: S): string {
    let sub: unknown;
    try {
      sub = (JSON.parse(Buffer.from(idToken?.split('.')[1] ?? '', 'base64url').toString('utf8')) as { sub?: unknown }).sub;
    } catch {
      // Handled below.
    }
    if (typeof sub !== 'string' || !sub) {
      throw new BadRequestException({ code: this.resource.exchangeFailedErrorCode, message: 'Microsoft did not say which account was connected. Try connecting again.' });
    }
    return sub;
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  protected mintState(payload: S): string {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = this.hmac(body);
    return `${body}.${sig}`;
  }

  protected async verifyState(state: string | undefined): Promise<S> {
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

    let payload: S;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as S;
    } catch {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload unparseable' });
    }
    if (!payload?.organizationId || !payload?.userId || typeof payload.expiresAt !== 'number' || typeof payload.nonce !== 'string' || !payload.nonce) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload incomplete' });
    }
    if (payload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    // Single-use enforcement. The per-vendor key prefix keeps the three
    // resources' nonce namespaces apart, but it does NOT prevent cross-vendor
    // replay on its own — a token minted at another vendor arrives here with a
    // FRESH, unclaimed nonce, so this SET-NX has nothing to catch. What stops
    // it is the vendor bound into the signature (see `hmac`), which rejects the
    // token above, before this line is reached.
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:${this.resource.statePrefix}:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }
    return payload;
  }

  /**
   * HMAC of `<resource.statePrefix>.<input>` under the shared Microsoft state
   * secret.
   *
   * The vendor is bound INSIDE the signed material. Every subclass reads the
   * same `MICROSOFT_OAUTH_STATE_SECRET` (see the class doc), so without this
   * binding the three resources produce mutually-verifiable state tokens: one
   * minted at m365's `/start` verifies at dynamics365's callback, which is a
   * scope-escalation primitive — the attacker consents on the vendor they
   * control and lands an instance on the one they do not.
   *
   * `statePrefix` is a dot-free slug ('microsoft' / 'dynamics365' /
   * 'power-bi') and `input` is base64url, so the `.` separator cannot be
   * pushed across the boundary to forge a different (prefix, body) split.
   *
   * Mirrors `AuthCodeOauthBaseService.hmac` — the same fix for the same flaw
   * in the sibling hierarchy. Keep the two in step.
   */
  protected hmac(input: string): string {
    return createHmac('sha256', this.envOr('MICROSOFT_OAUTH_STATE_SECRET')!).update(`${this.resource.statePrefix}.${input}`).digest('hex');
  }

  // ─── Microsoft API helpers ────────────────────────────────────────────────

  protected async exchangeCode(code: string, tenantId: string, scope: string): Promise<MicrosoftTokenResponse> {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: this.envOr('MICROSOFT_OAUTH_CLIENT_ID')!,
      client_secret: this.envOr('MICROSOFT_OAUTH_CLIENT_SECRET')!,
      redirect_uri: this.redirectUri()!,
      scope,
    });

    const resp = await fetchNoRedirect(`${MICROSOFT_TOKEN_BASE}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      this.logger.warn(`Microsoft /oauth2/v2.0/token (${this.resource.vendor}) returned HTTP ${resp.status}`);
      throw new BadRequestException({ code: this.resource.exchangeFailedErrorCode, message: `Microsoft returned HTTP ${resp.status}` });
    }
    return (await resp.json()) as MicrosoftTokenResponse;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  /**
   * Resolve the Azure AD tenant segment, validating it against
   * {@link MICROSOFT_TENANT_ID_RE} before it is interpolated into the authority
   * URL. Defaults to `common` when unset. A misconfigured tenant value fails
   * loudly (ServiceUnavailable — deployment config error) rather than silently
   * producing a malformed authority host.
   */
  protected resolveTenantId(): string {
    const tenantId = this.envOr('MICROSOFT_OAUTH_TENANT_ID') ?? 'common';
    if (!MICROSOFT_TENANT_ID_RE.test(tenantId)) {
      throw new ServiceUnavailableException({
        code: this.resource.notConfiguredErrorCode,
        message: `MICROSOFT_OAUTH_TENANT_ID is malformed. Must be 'common', 'organizations', 'consumers', a tenant GUID, or a verified domain (e.g. contoso.onmicrosoft.com).`,
      });
    }
    return tenantId;
  }

  protected envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  protected requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: this.resource.notConfiguredErrorCode,
        message: `This deployment has not configured Microsoft OAuth for ${this.resource.displayName}. Set MICROSOFT_OAUTH_CLIENT_ID, MICROSOFT_OAUTH_CLIENT_SECRET, MICROSOFT_OAUTH_STATE_SECRET, and the redirect URI env var.`,
      });
    }
  }
}
