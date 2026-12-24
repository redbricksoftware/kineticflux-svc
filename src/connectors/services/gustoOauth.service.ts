import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { fetchNoRedirect } from '../../shared/network/fetchNoRedirect.js';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { reissueOAuthSecretAndUpsertInstance } from './reissueOAuthInstance.util.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';
import { GustoTokenService, gustoApiBase, type GustoEnvironment } from './gustoToken.service.js';

/** Pinned Gusto API version for svc's own discovery call. Matches the runner's constant. */
const GUSTO_API_VERSION = '2026-12-01';

interface GustoTokenInfoResponse {
  resource?: { type?: string; uuid?: string };
  scope?: string;
}

/**
 * Gusto OAuth2 service (confidential server-side authorization-code flow).
 *
 * Key facts:
 *   - Authorize URL: `{apiBase}/oauth/authorize`
 *   - Token URL:     `{apiBase}/oauth/token`
 *   - `apiBase` is api.gusto.com (production) or api.gusto-demo.com (demo),
 *     selected by the deployment-level `GUSTO_ENVIRONMENT` setting. A Gusto
 *     OAuth application belongs to exactly one environment, so this is a
 *     deployment property, not a per-connection choice — but it is recorded on
 *     instance.metadata so the runner knows which host to call and so an
 *     instance created before an environment switch is still self-describing.
 *   - Token exchange: client_id + client_secret in the POST body (not Basic).
 *   - Access tokens live 2 hours; refresh tokens are SINGLE-USE.
 *   - Post-exchange discovery: `GET /v1/token_info` returns the resource the
 *     token is scoped to; `resource.uuid` is the company UUID every
 *     `/v1/companies/{id}/…` path is built from.
 *   - accessToken + refreshToken live in Vault via SecretRef (encrypted at rest).
 *   - companyUuid + environment + grantedScope are non-secret (instance.metadata).
 *   - Single-use state HMAC enforced via Redis nonce at `kf:oauth:gusto:state:{nonce}`.
 *
 * Env vars required:
 *   GUSTO_CLIENT_ID           — OAuth app client ID
 *   GUSTO_CLIENT_SECRET       — OAuth app client secret
 *   GUSTO_OAUTH_STATE_SECRET  — HMAC key for signing state tokens
 *   GUSTO_OAUTH_REDIRECT_URI  — Registered redirect URI (must match exactly)
 *   GUSTO_ENVIRONMENT         — `production` (default) or `demo`
 *
 * Unlike the v1-deferred-refresh vendors (AdRoll, Zoom's early cut), token
 * refresh is NOT deferred here: a 2-hour access token means a connection made
 * on Monday is dead by the time Tuesday's scheduled run fires, so
 * `materialiseGustoOAuth2` refreshes on the resolve path via
 * {@link GustoTokenService}.
 */
@Injectable()
export class GustoOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'gusto';
  protected readonly stateSecretEnvVar = 'GUSTO_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    private readonly gustoToken: GustoTokenService,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

  /**
   * Which Gusto deployment this svc's OAuth app belongs to. Anything other than
   * an explicit `demo` is production — a typo must never silently point a
   * production connection at the demo API (or the reverse), and production is
   * the safe reading of an ambiguous value because a demo credential simply
   * fails to authenticate there.
   */
  private environment(): GustoEnvironment {
    return this.envOr('GUSTO_ENVIRONMENT') === 'demo' ? 'demo' : 'production';
  }

  /**
   * Returns true when the deployment has the required Gusto OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Gusto"
   * button. GUSTO_ENVIRONMENT is deliberately NOT required — it defaults.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('GUSTO_CLIENT_ID') && this.envOr('GUSTO_CLIENT_SECRET') && this.envOr('GUSTO_OAUTH_STATE_SECRET') && this.envOr('GUSTO_OAUTH_REDIRECT_URI'));
  }

  /** Mints a fresh HMAC-signed state token and returns the Gusto authorize URL. */
  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId, connectorInstanceId });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.envOr('GUSTO_CLIENT_ID')!,
      redirect_uri: this.envOr('GUSTO_OAUTH_REDIRECT_URI')!,
      state,
    });
    return `${gustoApiBase(this.environment())}/oauth/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Gusto, exchanges the code, discovers
   * the company via `GET /v1/token_info`, then creates a SecretRef +
   * ConnectorInstance.
   *
   * Returns the new instance id so the callback HTML can postMessage it back to
   * the opener.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const environment = this.environment();

    const tokens = await this.gustoToken.exchangeCode({
      environment,
      clientId: this.envOr('GUSTO_CLIENT_ID')!,
      clientSecret: this.envOr('GUSTO_CLIENT_SECRET')!,
      code,
      redirectUri: this.envOr('GUSTO_OAUTH_REDIRECT_URI')!,
    });

    const { companyUuid, scope } = await this.fetchTokenInfo(environment, tokens.accessToken);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'gusto' } });
    if (!connector) {
      throw new BadRequestException({ code: 'GUSTO_CONNECTOR_NOT_SEEDED' });
    }

    // Reissue the OAuth SecretRef + repoint the ConnectorInstance in ONE txn so a
    // repoint failure can't strand the instance on the now-inactive old secret
    // (SVC-BUG-244 WS-E follow-up). secretName + instanceName are deterministic
    // per company; companyUuid/environment are non-sensitive metadata for the runner.
    //
    // `accessTokenExpiresAt` is persisted alongside the tokens so the resolve
    // path's expiry-aware gate has something to compare against on the very
    // first run — without it every first resolve would burn the single-use
    // refresh token immediately.
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: companyUuid, storedAs: { companyUuid } },
        secretName: `Gusto OAuth — ${companyUuid}`,
        secretValue: JSON.stringify({
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          accessTokenExpiresAt: Date.now() + tokens.expiresInSec * 1000,
        }),
        instanceName: `Gusto — ${companyUuid}`,
        authType: ConnectorAuthTypeENUM.GUSTO_OAUTH2,
        metadata: { companyUuid, environment, grantedScope: scope ?? null },
        eventSource: 'gusto-oauth',
      },
    );

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── Gusto API helpers ────────────────────────────────────────────────────

  /**
   * Read the company the freshly-minted token is scoped to.
   *
   * `GET /v1/token_info` returns `{ resource: { type, uuid }, scope }`. For an
   * app-integration token the resource is the Company and its `uuid` is the
   * company id — there is no separate "list my companies" call to make, and no
   * ambiguity about which company was granted.
   */
  private async fetchTokenInfo(environment: GustoEnvironment, accessToken: string): Promise<{ companyUuid: string; scope: string | null }> {
    const url = `${gustoApiBase(environment)}/v1/token_info`;

    let resp: Response;
    try {
      resp = await fetchNoRedirect(url, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
          'X-Gusto-API-Version': GUSTO_API_VERSION,
        },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BadRequestException({
        code: 'GUSTO_OAUTH_TOKEN_INFO_FAILED',
        message: `Unable to reach the Gusto API: ${msg}`,
      });
    }

    if (!resp.ok) {
      this.logger.warn(`Gusto /v1/token_info returned HTTP ${resp.status}`);
      throw new BadRequestException({
        code: 'GUSTO_OAUTH_TOKEN_INFO_FAILED',
        message: `Unable to read Gusto token info: HTTP ${resp.status}`,
      });
    }

    const body = (await resp.json()) as GustoTokenInfoResponse;
    const companyUuid = body?.resource?.uuid;

    if (typeof companyUuid !== 'string' || !companyUuid) {
      this.logger.error('Gusto /v1/token_info returned no resource.uuid');
      throw new BadRequestException({
        code: 'GUSTO_OAUTH_NO_COMPANY',
        message: 'Gusto did not report a company for this authorization. Ensure the account has access to at least one company.',
      });
    }

    return { companyUuid, scope: typeof body.scope === 'string' ? body.scope : null };
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'GUSTO_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Gusto OAuth. Set GUSTO_CLIENT_ID, GUSTO_CLIENT_SECRET, GUSTO_OAUTH_STATE_SECRET, and GUSTO_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
