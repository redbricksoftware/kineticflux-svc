import { BadRequestException, Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type Redis from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/dist/shared/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service';
import { SecretRefService } from '../../secretRefs/services/secretRef.service';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service';

interface StatePayload {
  organizationId: string;
  userId: string;
  nonce: string;
  expiresAt: number;
}

interface MicrosoftTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

/**
 * Power BI requires the application registration to have permission against
 * the Power BI Service API (https://analysis.windows.net/powerbi/api). The
 * `.default` scope syntax delegates the actual scope set to the consented
 * permissions on the Azure AD app — we only need to list the resource here
 * plus `offline_access` to get a refresh token.
 */
const POWER_BI_SCOPES = [
  'https://analysis.windows.net/powerbi/api/.default',
  'offline_access',
].join(' ');

const MICROSOFT_TOKEN_BASE = 'https://login.microsoftonline.com';
const MICROSOFT_AUTHORIZE_BASE = 'https://login.microsoftonline.com';

/**
 * Handles Power BI OAuth2 authorization-code grant.
 *
 * Reuses the SAME Azure AD app credentials as `MicrosoftOauthService`
 * (MICROSOFT_OAUTH_CLIENT_ID/SECRET/REDIRECT_URI/STATE_SECRET) but requests
 * a Power BI audience token. The Azure AD app must have API permissions for
 * Power BI Service granted in addition to Microsoft Graph.
 *
 * On callback, creates a `ConnectorInstance` with `vendor: 'power-bi'` and
 * `authType: MICROSOFT_OAUTH2`. The credential envelope shape is identical
 * to m365's, so the svc validate + resolve arms for MICROSOFT_OAUTH2 handle
 * it without changes.
 *
 * Env vars required (shared with M365):
 *   MICROSOFT_OAUTH_CLIENT_ID
 *   MICROSOFT_OAUTH_CLIENT_SECRET
 *   MICROSOFT_OAUTH_STATE_SECRET
 *   MICROSOFT_OAUTH_REDIRECT_URI
 *
 * NOTE: MICROSOFT_OAUTH_REDIRECT_URI must point at the Power BI callback
 * route (`/connectors/power-bi/oauth/callback`), not the m365 one. Deployments
 * with both connectors enabled register two redirect URIs on the same Azure
 * AD app.
 *
 * Optional:
 *   MICROSOFT_OAUTH_TENANT_ID — locks to a specific AAD tenant. Omit for 'common'.
 *   MICROSOFT_OAUTH_POWER_BI_REDIRECT_URI — overrides MICROSOFT_OAUTH_REDIRECT_URI
 *     specifically for the Power BI flow.
 */
@Injectable()
export class PowerBiOauthService {
  private readonly logger = new Logger(PowerBiOauthService.name);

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

  isConfigured(): boolean {
    return Boolean(
      this.envOr('MICROSOFT_OAUTH_CLIENT_ID') &&
        this.envOr('MICROSOFT_OAUTH_CLIENT_SECRET') &&
        this.envOr('MICROSOFT_OAUTH_STATE_SECRET') &&
        this.redirectUri(),
    );
  }

  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const tenantId = this.envOr('MICROSOFT_OAUTH_TENANT_ID') ?? 'common';

    const params = new URLSearchParams({
      client_id: this.envOr('MICROSOFT_OAUTH_CLIENT_ID')!,
      redirect_uri: this.redirectUri()!,
      response_type: 'code',
      scope: POWER_BI_SCOPES,
      state,
      response_mode: 'query',
    });

    return `${MICROSOFT_AUTHORIZE_BASE}/${encodeURIComponent(tenantId)}/oauth2/v2.0/authorize?${params.toString()}`;
  }

  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const tenantId = this.envOr('MICROSOFT_OAUTH_TENANT_ID') ?? 'common';
    const tokens = await this.exchangeCode(code, tenantId);

    if (tokens.error || !tokens.access_token || !tokens.refresh_token) {
      throw new BadRequestException({
        code: 'POWER_BI_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'Microsoft rejected the OAuth code.',
      });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'power-bi' } });
    if (!connector) {
      throw new BadRequestException({ code: 'POWER_BI_CONNECTOR_NOT_SEEDED' });
    }

    const clientId = this.envOr('MICROSOFT_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('MICROSOFT_OAUTH_CLIENT_SECRET')!;

    const vaultPayload = {
      clientSecret,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
    };

    const secretName = `Power BI OAuth — ${payload.organizationId}`;
    const secret = await this.secretRefService.create(
      payload.organizationId,
      { name: secretName, kind: SecretKindENUM.GENERIC, value: JSON.stringify(vaultPayload) },
      payload.userId,
    );

    const metadata: Record<string, unknown> = {
      tenantId,
      clientId,
      grantedScopes: tokens.scope ?? POWER_BI_SCOPES,
    };

    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Power BI`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.MICROSOFT_OAUTH2,
      enabled: true,
      metadata,
    });
    const saved = await this.instanceWrite.save(instance);

    await this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'power-bi-oauth',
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

    // Distinct Redis prefix so a state nonce minted for the m365 flow cannot
    // be replayed against the power-bi flow.
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:power-bi:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }
    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('MICROSOFT_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── Microsoft API helpers ────────────────────────────────────────────────

  private async exchangeCode(code: string, tenantId: string): Promise<MicrosoftTokenResponse> {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: this.envOr('MICROSOFT_OAUTH_CLIENT_ID')!,
      client_secret: this.envOr('MICROSOFT_OAUTH_CLIENT_SECRET')!,
      redirect_uri: this.redirectUri()!,
      scope: POWER_BI_SCOPES,
    });

    const resp = await fetch(`${MICROSOFT_TOKEN_BASE}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`Microsoft /oauth2/v2.0/token (Power BI) returned HTTP ${resp.status}`);
      throw new BadRequestException({ code: 'POWER_BI_OAUTH_EXCHANGE_FAILED', message: `Microsoft returned HTTP ${resp.status}` });
    }
    return (await resp.json()) as MicrosoftTokenResponse;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  /**
   * The Power BI callback URL. Defaults to MICROSOFT_OAUTH_REDIRECT_URI for
   * deployments that haven't set a Power-BI-specific override, but most
   * production deployments will want MICROSOFT_OAUTH_POWER_BI_REDIRECT_URI
   * set explicitly so the m365 and Power BI flows route to their own
   * callback endpoints.
   */
  private redirectUri(): string | undefined {
    return this.envOr('MICROSOFT_OAUTH_POWER_BI_REDIRECT_URI') ?? this.envOr('MICROSOFT_OAUTH_REDIRECT_URI');
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'POWER_BI_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Microsoft OAuth for Power BI. Set MICROSOFT_OAUTH_CLIENT_ID, MICROSOFT_OAUTH_CLIENT_SECRET, MICROSOFT_OAUTH_STATE_SECRET, and MICROSOFT_OAUTH_REDIRECT_URI (or MICROSOFT_OAUTH_POWER_BI_REDIRECT_URI).',
      });
    }
  }
}
