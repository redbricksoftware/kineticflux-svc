import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { LinearClient } from '@linear/sdk';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';

interface LinearOAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

/**
 * Linear OAuth2 service.
 *
 * Key differences from Notion OAuth:
 *
 * - Token exchange uses client_id + client_secret in the form body (NOT
 *   Basic auth). Linear does not use HTTP Basic auth for token exchange.
 * - Scopes are comma-separated (NOT space-separated).
 * - HAS refresh tokens — access tokens expire (~10 min). Both tokens are
 *   stored in the Vault envelope: { accessToken, refreshToken }.
 * - Single global API domain (api.linear.app) — no subdomain needed.
 * - After token exchange, call LinearClient.organization to get the
 *   workspace name for the instance label.
 *
 * Env vars required:
 *   LINEAR_OAUTH_CLIENT_ID     — OAuth app client ID from linear.app/settings/api
 *   LINEAR_OAUTH_CLIENT_SECRET — OAuth app client secret
 *   LINEAR_OAUTH_STATE_SECRET  — HMAC key for signing state tokens
 *   LINEAR_OAUTH_REDIRECT_URI  — Registered redirect URI (must match exactly)
 *
 * State redis key: `kf:oauth:linear:state:<nonce>` (single-use enforcement).
 */
@Injectable()
export class LinearOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'linear';
  protected readonly stateSecretEnvVar = 'LINEAR_OAUTH_STATE_SECRET';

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
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

  /**
   * Returns true when the deployment has the required Linear OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Linear"
   * button. See the Jira pattern for the deployment-gate rationale.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('LINEAR_OAUTH_CLIENT_ID') && this.envOr('LINEAR_OAUTH_CLIENT_SECRET') && this.envOr('LINEAR_OAUTH_STATE_SECRET') && this.envOr('LINEAR_OAUTH_REDIRECT_URI'));
  }

  /**
   * Mints a fresh HMAC-signed state token and returns the Linear authorize URL.
   * Linear uses a single global auth endpoint — no subdomain required.
   */
  buildAuthorizeUrl(organizationId: string, userId: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId });
    const params = new URLSearchParams({
      client_id: this.envOr('LINEAR_OAUTH_CLIENT_ID')!,
      redirect_uri: this.envOr('LINEAR_OAUTH_REDIRECT_URI')!,
      response_type: 'code',
      scope: 'read,write',
      state,
    });
    return `https://linear.app/oauth/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Linear, exchanges the code using
   * client credentials in the request body (NOT Basic auth), creates a
   * SecretRef + ConnectorInstance.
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
      this.logger.warn('Linear OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({
        code: 'LINEAR_OAUTH_EXCHANGE_FAILED',
        message: 'Linear OAuth failed. Ensure you granted all requested permissions and try again.',
      });
    }

    if (!tokens.refresh_token) {
      throw new BadRequestException({
        code: 'LINEAR_OAUTH_EXCHANGE_FAILED',
        message: 'Linear did not return a refresh token. Ensure the application has offline_access scope.',
      });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'linear' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Linear at startup.
      throw new BadRequestException({ code: 'LINEAR_CONNECTOR_NOT_SEEDED' });
    }

    // Resolve the workspace name for the instance label via the Linear SDK.
    let workspaceName = 'Linear workspace';
    try {
      const client = new LinearClient({ accessToken: tokens.access_token });
      const org = await client.organization;
      if (org?.name) {
        workspaceName = org.name;
      }
    } catch (err) {
      // Non-fatal — use fallback label. The connector instance is still created.
      this.logger.warn(`LinearOauthService: failed to fetch organization name: ${(err as Error).message}`);
    }

    // 1) SecretRef carrying the OAuth tokens. Both tokens are stored so the
    //    runner can refresh access tokens when they expire.
    // reissueActive (not create): secretName is deterministic per workspace, so a
    // reconnect must retire the prior active ref + insert the new one atomically
    // or UQ_secret_refs_org_name 500s the reconnect (SVC-BUG-244).
    const secretName = `Linear OAuth — ${workspaceName}`;
    const secret = await this.secretRefService.reissueActive(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({
          accessToken: tokens.access_token,
          refreshToken: tokens.refresh_token,
        }),
      },
      payload.userId,
    );

    // 2) Upsert ConnectorInstance. The instance name is deterministic per
    // workspace, so detect an existing instance for (org, connector, name) and
    // update it in place — an unconditional INSERT collides on
    // UQ_connector_instances_org_name (organizationId, name) on reconnect
    // (SVC-BUG-245).
    const instanceName = `Linear — ${workspaceName}`;
    const newMetadata = {
      workspaceName,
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
        source: 'linear-oauth',
      });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.LINEAR_OAUTH2,
        enabled: true,
        metadata: newMetadata,
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', {
        organizationId: payload.organizationId,
        connectorInstanceId: saved.connectorInstanceId,
        actorUserId: payload.userId,
        source: 'linear-oauth',
      });
    }

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── Linear API helpers ───────────────────────────────────────────────────

  /**
   * Exchange an authorization code for an access token using Linear's
   * token endpoint.
   *
   * IMPORTANT: Linear requires the client credentials in the request body
   * (client_id and client_secret as form fields), NOT in an HTTP Basic auth
   * header. This is the key difference from Notion.
   */
  private async exchangeCode(code: string): Promise<LinearOAuthTokenResponse> {
    const clientId = this.envOr('LINEAR_OAUTH_CLIENT_ID')!;
    const clientSecret = this.envOr('LINEAR_OAUTH_CLIENT_SECRET')!;
    const redirectUri = this.envOr('LINEAR_OAUTH_REDIRECT_URI')!;

    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
    });

    const resp = await fetch('https://api.linear.app/oauth/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
    });

    if (!resp.ok) {
      this.logger.warn(`Linear /oauth/token returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'LINEAR_OAUTH_EXCHANGE_FAILED',
        message: `Linear returned HTTP ${resp.status}`,
      });
    }

    return (await resp.json()) as LinearOAuthTokenResponse;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'LINEAR_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Linear OAuth. Set LINEAR_OAUTH_CLIENT_ID, LINEAR_OAUTH_CLIENT_SECRET, LINEAR_OAUTH_STATE_SECRET, and LINEAR_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
