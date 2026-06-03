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

interface JiraOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface JiraAccessibleResource {
  id: string;
  name: string;
  url: string;
  avatarUrl: string;
  scopes: string[];
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

/**
 * Jira Cloud OAuth2 service (confidential server-side flow, no PKCE).
 *
 * Key differences from Zendesk OAuth (which is per-tenant):
 *   - Jira uses a SINGLE global authorize endpoint: auth.atlassian.com/authorize
 *   - No subdomain in the start body — the cloud ID is derived post-auth from
 *     the accessible-resources endpoint.
 *   - Jira issues BOTH an access_token AND a refresh_token (unlike Zendesk v1).
 *     Both tokens are stored in the SecretRef Vault payload.
 *   - cloudId is fetched from GET https://api.atlassian.com/oauth/token/accessible-resources
 *     using the access token, and stored on ConnectorInstance.metadata.cloudId.
 *   - The state payload has NO subdomain field (same as Notion).
 *
 * Scopes: read:jira-work write:jira-work read:jira-user offline_access
 *
 * Env vars required:
 *   JIRA_OAUTH_CLIENT_ID      — OAuth app client ID from developer.atlassian.com
 *   JIRA_OAUTH_CLIENT_SECRET  — OAuth app client secret
 *   JIRA_OAUTH_STATE_SECRET   — HMAC key for signing state tokens
 *   JIRA_OAUTH_REDIRECT_URI   — Registered redirect URI (must match exactly)
 *
 * State redis key: `kf:oauth:jira:state:<nonce>` (single-use enforcement).
 *
 * NOTE (v1): The runner re-resolves credentials from svc on each run — it does NOT
 * automatically refresh the access token between runs. Re-connection through the
 * OAuth modal is the recovery path if the access token expires. Refresh token
 * rotation is a v2 concern.
 */
@Injectable()
export class JiraOauthService {
  private readonly logger = new Logger(JiraOauthService.name);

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
   * Returns true when the deployment has the required Jira OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Jira"
   * button. See the Zendesk pattern for the deployment-gate rationale.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('JIRA_OAUTH_CLIENT_ID') && this.envOr('JIRA_OAUTH_CLIENT_SECRET') && this.envOr('JIRA_OAUTH_STATE_SECRET') && this.envOr('JIRA_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the Jira authorize URL.
   * Unlike Zendesk, Jira uses a single global auth endpoint (auth.atlassian.com) —
   * no subdomain is needed in the start body.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const params = new URLSearchParams({
      audience: 'api.atlassian.com',
      client_id: this.envOr('JIRA_OAUTH_CLIENT_ID')!,
      scope: 'read:jira-work write:jira-work read:jira-user offline_access',
      redirect_uri: this.envOr('JIRA_OAUTH_REDIRECT_URI')!,
      state,
      response_type: 'code',
      prompt: 'consent',
    });
    return `https://auth.atlassian.com/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Atlassian, exchanges the code at
   * https://auth.atlassian.com/oauth/token, fetches the first cloud ID from
   * the accessible-resources endpoint, then creates a SecretRef + ConnectorInstance.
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
        code: 'JIRA_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'Atlassian rejected the OAuth code.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'JIRA_OAUTH_MISSING_REFRESH_TOKEN',
        message: 'Atlassian did not return a refresh_token. Ensure the offline_access scope is requested.',
      });
    }

    // Fetch the cloud ID from the accessible-resources endpoint.
    // We take the first accessible site's id as the cloudId. Validated as UUID
    // before storing per the security review requirement.
    const cloudId = await this.fetchCloudId(tokens.access_token);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'jira' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Jira at startup.
      throw new BadRequestException({ code: 'JIRA_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying accessToken + refreshToken (both sensitive).
    const secretName = `Jira OAuth — ${cloudId}`;
    const secret = await this.secretRefService.create(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token }),
      },
      payload.userId,
    );

    // 2) ConnectorInstance bound to the SecretRef.
    // cloudId is non-sensitive and stored on metadata so the resolver can build
    // the per-site API host without re-fetching accessible-resources.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Jira — ${cloudId}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.JIRA_OAUTH2,
      enabled: true,
      metadata: {
        cloudId,
        grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean),
      },
    });
    const saved = await this.instanceWrite.save(instance);

    this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'jira-oauth',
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
    const claim = await this.redis.set(`kf:oauth:jira:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }

    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('JIRA_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── Atlassian API helpers ────────────────────────────────────────────────

  /**
   * Exchange an authorization code for tokens using Atlassian's token endpoint.
   * Confidential client — credentials go in the POST body (NOT Basic auth header).
   */
  private async exchangeCode(code: string): Promise<JiraOAuthTokenResponse> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: this.envOr('JIRA_OAUTH_CLIENT_ID')!,
      client_secret: this.envOr('JIRA_OAUTH_CLIENT_SECRET')!,
      code,
      redirect_uri: this.envOr('JIRA_OAUTH_REDIRECT_URI')!,
    });

    const resp = await fetch('https://auth.atlassian.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`Atlassian /oauth/token returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'JIRA_OAUTH_EXCHANGE_FAILED',
        message: `Atlassian returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as JiraOAuthTokenResponse;
  }

  /**
   * Fetch the first accessible Jira Cloud site ID from the accessible-resources
   * endpoint. The cloud ID is a UUID — validate the format before returning.
   *
   * Security: the cloudId is UUID-validated (/^[0-9a-f-]{36}$/i) before it can
   * be embedded in any URL. This prevents SSRF via a crafted cloud ID.
   */
  private async fetchCloudId(accessToken: string): Promise<string> {
    const resp = await fetch('https://api.atlassian.com/oauth/token/accessible-resources', {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    });

    if (!resp.ok) {
      this.logger.warn(`Atlassian accessible-resources returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'JIRA_OAUTH_NO_CLOUD_ID',
        message: `Unable to fetch accessible-resources: HTTP ${resp.status}`,
      });
    }

    const resources = (await resp.json()) as JiraAccessibleResource[];
    if (!Array.isArray(resources) || resources.length === 0) {
      throw new BadRequestException({
        code: 'JIRA_OAUTH_NO_CLOUD_ID',
        message: 'No accessible Jira Cloud sites found. Ensure the account has access to at least one Jira Cloud site.',
      });
    }

    const cloudId = resources[0].id;
    // UUID validation: /^[0-9a-f-]{36}$/i — per security review requirement.
    if (!/^[0-9a-f-]{36}$/i.test(cloudId)) {
      this.logger.error(`Atlassian accessible-resources returned invalid cloudId: "${cloudId}"`);
      throw new BadRequestException({
        code: 'JIRA_OAUTH_INVALID_CLOUD_ID',
        message: 'Atlassian returned an invalid cloud ID format.',
      });
    }

    return cloudId;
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
        code: 'JIRA_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Jira OAuth. Set JIRA_OAUTH_CLIENT_ID, JIRA_OAUTH_CLIENT_SECRET, JIRA_OAUTH_STATE_SECRET, and JIRA_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
