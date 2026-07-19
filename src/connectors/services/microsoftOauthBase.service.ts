import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';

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
   * Redis key prefix for OAuth state nonces. MUST be vendor-distinct so a
   * nonce minted for one flow cannot be replayed against another's callback.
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
    protected readonly instanceWrite: Repository<ConnectorInstance>,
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
  protected makeBaseStatePayload(organizationId: string, userId: string): MicrosoftOauthStatePayload {
    return {
      organizationId,
      userId,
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

    // reissueActive (not create): secretName is CONSTANT per (org, vendor), so a
    // reconnect must retire the prior active ref + insert the new one atomically
    // or UQ_secret_refs_org_name 500s the reconnect (SVC-BUG-244). Applies to
    // every Microsoft-family subclass (m365, dynamics365, power-bi).
    const secretName = `${this.resource.displayName} OAuth — ${payload.organizationId}`;
    const secret = await this.secretRefService.reissueActive(payload.organizationId, { name: secretName, kind: SecretKindENUM.GENERIC, value: JSON.stringify(vaultPayload) }, payload.userId);

    const metadata: Record<string, unknown> = {
      tenantId,
      clientId,
      grantedScopes: tokens.scope ?? scope,
      ...this.getExtraMetadata(payload),
    };

    // Upsert ConnectorInstance. The instance name is CONSTANT per vendor
    // (`this.resource.displayName`), so detect an existing instance for
    // (org, connector, name) and update it in place — an unconditional INSERT
    // collides on UQ_connector_instances_org_name (organizationId, name) on
    // reconnect (SVC-BUG-245). This base had no existing-instance branch at all,
    // so all three Microsoft-family vendors 500'd on the instance INSERT too.
    const instanceName = this.resource.displayName;
    const existing = await this.instanceWrite.findOne({ where: { organizationId: payload.organizationId, connectorId: connector.connectorId, name: instanceName } });

    let saved: ConnectorInstance;
    if (existing) {
      existing.secretRefId = secret.secretRefId;
      existing.enabled = true;
      existing.metadata = metadata;
      saved = await this.instanceWrite.save(existing);
      this.events.emit('connector_instance.updated', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: `${this.resource.statePrefix}-oauth`,
      });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
        enabled: true,
        metadata,
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: `${this.resource.statePrefix}-oauth`,
      });
    }

    return { connectorInstanceId: saved.connectorInstanceId };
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

    // Per-vendor Redis prefix prevents cross-vendor state replay.
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:${this.resource.statePrefix}:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }
    return payload;
  }

  protected hmac(input: string): string {
    return createHmac('sha256', this.envOr('MICROSOFT_OAUTH_STATE_SECRET')!).update(input).digest('hex');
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

    const resp = await fetch(`${MICROSOFT_TOKEN_BASE}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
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
