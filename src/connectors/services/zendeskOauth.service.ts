import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM, ConnectorInstance } from '@kineticflux/shared-dto';
import { SecretKindENUM } from '@kineticflux/shared-dto/enums/secretKind.enum';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService, type AuthCodeOauthStatePayload } from './authCodeOauthBase.service.js';

interface ZendeskStatePayload extends AuthCodeOauthStatePayload {
  subdomain: string;
}

interface ZendeskOAuthTokenResponse {
  access_token?: string;
  token_type?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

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
export class ZendeskOauthService extends AuthCodeOauthBaseService<ZendeskStatePayload> {
  protected readonly statePrefix = 'zendesk';
  protected readonly stateSecretEnvVar = 'ZENDESK_OAUTH_STATE_SECRET';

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
   * Returns true when the deployment has the ZENDESK_OAUTH_CLIENT_ID/SECRET +
   * ZENDESK_OAUTH_STATE_SECRET + ZENDESK_OAUTH_REDIRECT_URI env vars set.
   * The web modal calls this to decide whether to show the "Connect with
   * Zendesk" button. See spec §3 "Feature gate".
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('ZENDESK_OAUTH_CLIENT_ID') && this.envOr('ZENDESK_OAUTH_CLIENT_SECRET') && this.envOr('ZENDESK_OAUTH_STATE_SECRET') && this.envOr('ZENDESK_OAUTH_REDIRECT_URI'));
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

    const state = this.mintSubdomainState({ organizationId, userId, subdomain });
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
      // Log the full IdP response server-side; never relay error_description to the browser (XC-oauth-F2).
      this.logger.warn('Zendesk OAuth token exchange failed', { error: tokens.error });
      throw new BadRequestException({ code: 'ZENDESK_OAUTH_EXCHANGE_FAILED', message: 'Zendesk OAuth failed. Ensure you granted all requested permissions and try again.' });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'zendesk' } });
    if (!connector) {
      // Should never happen — connector seed bootstraps Zendesk at startup.
      throw new BadRequestException({ code: 'ZENDESK_CONNECTOR_NOT_SEEDED' });
    }

    // 1) SecretRef carrying the OAuth access token. reissueActive (not create):
    // the secretName is deterministic per subdomain, so reconnecting the same
    // account must retire the prior active ref + insert the new one atomically,
    // else the partial unique index UQ_secret_refs_org_name 500s (SVC-BUG-244).
    const secretName = `Zendesk OAuth — ${payload.subdomain}`;
    const secret = await this.secretRefService.reissueActive(payload.organizationId, { name: secretName, kind: SecretKindENUM.GENERIC, value: JSON.stringify({ accessToken: tokens.access_token }) }, payload.userId);

    // 2) Upsert ConnectorInstance: detect an existing instance for (org, subdomain)
    // and update in place to avoid colliding on UQ_connector_instances_org_name when
    // reconnecting the same Zendesk account (svc-14-F1).
    const instanceName = `Zendesk — ${payload.subdomain}`;
    const newMetadata = { subdomain: payload.subdomain, grantedScopes: (tokens.scope ?? '').split(/\s+/).filter(Boolean) };

    const existing = await this.instanceWrite.findOne({ where: { organizationId: payload.organizationId, connectorId: connector.connectorId, name: instanceName } });

    let saved: ConnectorInstance;
    if (existing) {
      existing.secretRefId = secret.secretRefId;
      existing.enabled = true;
      existing.metadata = newMetadata;
      saved = await this.instanceWrite.save(existing);
      this.events.emit('connector_instance.updated', { organizationId: payload.organizationId, connectorInstanceId: saved.connectorInstanceId, actorUserId: payload.userId, source: 'zendesk-oauth' });
    } else {
      const instance = this.instanceWrite.create({
        organizationId: payload.organizationId,
        connectorId: connector.connectorId,
        name: instanceName,
        secretRefId: secret.secretRefId,
        authType: ConnectorAuthTypeENUM.ZENDESK_OAUTH2,
        enabled: true,
        metadata: newMetadata,
      });
      saved = await this.instanceWrite.save(instance);
      this.events.emit('connector_instance.created', { organizationId: payload.organizationId, connectorInstanceId: saved.connectorInstanceId, actorUserId: payload.userId, source: 'zendesk-oauth' });
    }

    return { connectorInstanceId: saved.connectorInstanceId, subdomain: payload.subdomain };
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintSubdomainState(input: { organizationId: string; userId: string; subdomain: string }): string {
    return this.signState({ ...this.makeBaseStatePayload(input.organizationId, input.userId), subdomain: input.subdomain });
  }

  /**
   * Zendesk's authorize/token endpoints are per-tenant, so the subdomain is
   * bound into the signed state. Runs between the base-field and expiry checks
   * — same position (and error code/message) as the prior inline guard.
   */
  protected override validateExtraStateFields(payload: ZendeskStatePayload): void {
    if (typeof payload.subdomain !== 'string' || !payload.subdomain) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload missing subdomain' });
    }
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

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({ code: 'ZENDESK_OAUTH_NOT_CONFIGURED', message: 'This deployment has not configured Zendesk OAuth. See docs/superpowers/specs/2026-05-23-zendesk-oauth2-design.md.' });
    }
  }
}
