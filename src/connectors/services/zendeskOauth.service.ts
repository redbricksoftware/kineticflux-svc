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
  subdomain: string;
  nonce: string;
  expiresAt: number;
}

interface ZendeskOAuthTokenResponse {
  access_token?: string;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

// Zendesk subdomain regex — same constraint used in the runner _shared.ts and
// shared-dto ZendeskOAuth2CredentialsDTO. Reject dots, slashes, percent-encoding,
// uppercase, leading/trailing hyphens to prevent SSRF via crafted subdomains.
const ZENDESK_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Mirrors SlackOauthService for Zendesk.
 *
 * Unlike Slack (`slack.com/oauth/v2/authorize`) or Google
 * (`accounts.google.com/o/oauth2/v2/auth`), Zendesk's authorize and token
 * endpoints are **per-tenant**:
 *
 *   GET  https://{subdomain}.zendesk.com/oauth/authorizations/new
 *   POST https://{subdomain}.zendesk.com/oauth/tokens
 *
 * This forces the subdomain to be known BEFORE the redirect. The subdomain is
 * validated with a strict regex at `buildAuthorizeUrl` time, embedded in the
 * HMAC-signed state payload, and re-read from the verified state inside
 * `completeCallback`. Tampering the subdomain in the state breaks the HMAC
 * and is rejected before any token exchange occurs.
 *
 * v1 deploys a single platform-wide OAuth app (ZENDESK_OAUTH_CLIENT_ID /
 * ZENDESK_OAUTH_CLIENT_SECRET). This binds the authorize flow to the Zendesk
 * subdomain where the app was registered (`redbricksoftware.zendesk.com` in
 * dev) — third-party customer subdomains will receive a `client_id not found`
 * error until v2 ships BYO OAuth app. See the v2 notes in the spec.
 *
 * No refresh tokens in v1 — `read write` scope returns a long-lived access
 * token. Re-connection (through the modal) is the recovery path if it is
 * revoked.
 *
 * Spec: docs/superpowers/specs/2026-05-23-zendesk-oauth2-design.md
 */
@Injectable()
export class ZendeskOauthService {
  private readonly logger = new Logger(ZendeskOauthService.name);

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
   * Returns true when the deployment has the ZENDESK_OAUTH_CLIENT_ID/SECRET +
   * ZENDESK_OAUTH_STATE_SECRET + ZENDESK_OAUTH_REDIRECT_URI env vars set.
   * The web modal calls this to decide whether to show the "Connect with
   * Zendesk" button. See spec §3 "Feature gate".
   */
  isConfigured(): boolean {
    return Boolean(
      this.envOr('ZENDESK_OAUTH_CLIENT_ID') &&
        this.envOr('ZENDESK_OAUTH_CLIENT_SECRET') &&
        this.envOr('ZENDESK_OAUTH_STATE_SECRET') &&
        this.envOr('ZENDESK_OAUTH_REDIRECT_URI'),
    );
  }

  /**
   * Validates the subdomain, mints a fresh HMAC-signed state token (including
   * subdomain) and builds the per-tenant Zendesk authorize URL. The subdomain
   * is embedded in both the URL host and the state payload so the callback
   * knows which Zendesk tenant to exchange the code against.
   */
  buildAuthorizeUrl(organizationId: string, userId: string, subdomain: string): string {
    this.requireConfigured();

    if (!subdomain || !ZENDESK_SUBDOMAIN_RE.test(subdomain)) {
      throw new BadRequestException({ code: 'ZENDESK_OAUTH_SUBDOMAIN_INVALID', message: `Invalid Zendesk subdomain "${subdomain}". Must match ^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$` });
    }

    const state = this.mintState({ organizationId, userId, subdomain });
    const params = new URLSearchParams({
      client_id: this.envOr('ZENDESK_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('ZENDESK_OAUTH_REDIRECT_URI')!,
      response_type: 'code',
      scope: 'read write',
      state,
    });
    return `https://${subdomain}.zendesk.com/oauth/authorizations/new?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Zendesk, exchanges the code against
   * the per-tenant token endpoint, creates a SecretRef + ConnectorInstance.
   * Returns the new instance id and subdomain so the callback HTML can
   * postMessage them back to the opener.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string; subdomain: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const tokens = await this.exchangeCode(code, payload.subdomain);

    if (tokens.error || !tokens.access_token) {
      throw new BadRequestException({ code: 'ZENDESK_OAUTH_EXCHANGE_FAILED', message: tokens.error_description ?? tokens.error ?? 'Zendesk rejected the OAuth code.' });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'zendesk' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Zendesk at startup.
      throw new BadRequestException({ code: 'ZENDESK_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying the OAuth access token.
    const secretName = `Zendesk OAuth — ${payload.subdomain}`;
    const secret = await this.secretRefService.create(
      payload.organizationId,
      { name: secretName, kind: SecretKindENUM.GENERIC, value: JSON.stringify({ accessToken: tokens.access_token }) },
      payload.userId,
    );

    // 2) ConnectorInstance bound to the SecretRef + metadata.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Zendesk — ${payload.subdomain}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
      enabled: true,
      metadata: {
        subdomain: payload.subdomain,
        grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean),
      },
    });
    const saved = await this.instanceWrite.save(instance);

    await this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'zendesk-oauth',
    });

    return { connectorInstanceId: saved.connectorInstanceId, subdomain: payload.subdomain };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintState(input: { organizationId: string; userId: string; subdomain: string }): string {
    const payload: StatePayload = {
      organizationId: input.organizationId,
      userId: input.userId,
      subdomain: input.subdomain,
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
    if (typeof payload.subdomain !== 'string' || !payload.subdomain) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload missing subdomain' });
    }
    if (payload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    // SECURITY (audit 2026-05-21 svc-Vuln-4): single-use state enforcement.
    // See googleOauth.service.ts verifyState for the rationale — same pattern.
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:zendesk:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }
    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('ZENDESK_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── Zendesk API helpers ──────────────────────────────────────────────────

  private async exchangeCode(code: string, subdomain: string): Promise<ZendeskOAuthTokenResponse> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: this.envOr('ZENDESK_OAUTH_CLIENT_ID')!,
      client_secret: this.envOr('ZENDESK_OAUTH_CLIENT_SECRET')!,
      redirect_uri: this.envOr('ZENDESK_OAUTH_REDIRECT_URI')!,
      scope: 'read write',
    });

    const resp = await fetch(`https://${subdomain}.zendesk.com/oauth/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`Zendesk /oauth/tokens returned HTTP ${resp.status} for subdomain "${subdomain}"`);
      throw new BadRequestException({ code: 'ZENDESK_OAUTH_EXCHANGE_FAILED', message: `Zendesk returned HTTP ${resp.status}` });
    }
    return (await resp.json()) as ZendeskOAuthTokenResponse;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({ code: 'ZENDESK_OAUTH_NOT_CONFIGURED', message: 'This deployment has not configured Zendesk OAuth. See docs/superpowers/specs/2026-05-23-zendesk-oauth2-design.md.' });
    }
  }
}
