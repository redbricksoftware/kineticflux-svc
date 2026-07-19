import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';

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
export class JiraOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'jira';
  protected readonly stateSecretEnvVar = 'JIRA_OAUTH_STATE_SECRET';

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
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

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
      // Log the full IdP response server-side; never relay error_description to the browser (XC-oauth-F2).
      this.logger.warn('Jira OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'JIRA_OAUTH_EXCHANGE_FAILED',
        message: 'Atlassian OAuth failed. Ensure you granted all requested permissions and try again.',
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
    // reissueActive (not create): secretName is deterministic per cloudId, so a
    // reconnect must retire the prior active ref + insert the new one atomically
    // or UQ_secret_refs_org_name 500s the reconnect (SVC-BUG-244).
    const secretName = `Jira OAuth — ${cloudId}`;
    const secret = await this.secretRefService.reissueActive(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({ accessToken: tokens.access_token, refreshToken: tokens.refresh_token }),
      },
      payload.userId,
    );

    // 2) Upsert ConnectorInstance. The instance name is deterministic per cloudId,
    // so detect an existing instance for (org, connector, name) and update it in
    // place — an unconditional INSERT collides on
    // UQ_connector_instances_org_name (organizationId, name) on reconnect
    // (SVC-BUG-245). cloudId is non-sensitive and stored on metadata so the
    // resolver can build the per-site API host without re-fetching
    // accessible-resources.
    const instanceName = `Jira — ${cloudId}`;
    const newMetadata = {
      cloudId,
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
        source: 'jira-oauth',
      });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.JIRA_OAUTH2,
        enabled: true,
        metadata: newMetadata,
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: 'jira-oauth',
      });
    }

    return { connectorInstanceId: saved.connectorInstanceId };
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

  protected override envOr(name: string): string | undefined {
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
