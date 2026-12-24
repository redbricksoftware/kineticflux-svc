import { BadRequestException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { Redis } from 'ioredis';
import { Connector, ConnectorAuthTypeENUM } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import { reissueOAuthSecretAndUpsertInstance } from './reissueOAuthInstance.util.js';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service.js';
import { AuthCodeOauthBaseService } from './authCodeOauthBase.service.js';
import { SquareTokenService, squareApiBase, type SquareEnvironment } from './squareToken.service.js';

/**
 * OAuth scopes requested at authorize time.
 *
 * Deliberately the narrow set the four shipped components actually need, not
 * the full Square catalogue: reading payments and the customer directory,
 * writing customers, creating checkout links (which needs PAYMENTS_WRITE and both ORDERS scopes), and reading the merchant profile
 * (which is what makes `GET /v2/locations` work). Square shows the seller this
 * list on the consent screen, so an over-broad request is both a trust cost and
 * a real one — a compromised token can do whatever was granted.
 *
 * Square's authorize endpoint expects these SPACE-delimited (the OAuth2
 * default), unlike the comma-delimited Pinterest wrinkle.
 */
const SQUARE_OAUTH_SCOPES = ['MERCHANT_PROFILE_READ', 'PAYMENTS_READ', 'PAYMENTS_WRITE', 'CUSTOMERS_READ', 'CUSTOMERS_WRITE', 'ORDERS_READ', 'ORDERS_WRITE'];

/**
 * Square OAuth2 service (confidential server-side authorization-code flow).
 *
 * Key facts:
 *   - Authorize URL: `{apiBase}/oauth2/authorize`
 *   - Token URL:     `{apiBase}/oauth2/token` (JSON body, not form-encoded)
 *   - `apiBase` is connect.squareup.com (production) or
 *     connect.squareupsandbox.com (sandbox), selected by the deployment-level
 *     `SQUARE_ENVIRONMENT` setting. A Square application's credentials belong
 *     to one environment, so this is a deployment property, not a per-connection
 *     choice — but it is recorded on instance.metadata so the runner knows which
 *     host to call and so an instance created before an environment switch is
 *     still self-describing.
 *   - Access tokens expire after 30 days; code-flow refresh tokens are
 *     multi-use and do not expire until revoked.
 *   - Post-exchange discovery: `merchant_id` arrives on the token response
 *     itself, so the only extra call is `GET /v2/locations` to record a primary
 *     location (needed by the payment-link component's quick-pay shape).
 *   - accessToken + refreshToken live in Vault via SecretRef (encrypted at rest).
 *   - merchantId + environment + locationId + merchantName are non-secret
 *     (instance.metadata).
 *   - Single-use state HMAC enforced via Redis nonce at `kf:oauth:square:state:{nonce}`.
 *
 * Env vars required:
 *   SQUARE_CLIENT_ID          — Application ID
 *   SQUARE_CLIENT_SECRET      — Application Secret
 *   SQUARE_OAUTH_STATE_SECRET — HMAC key for signing state tokens
 *   SQUARE_OAUTH_REDIRECT_URI — Registered redirect URI (must match exactly)
 *   SQUARE_ENVIRONMENT        — `production` (default) or `sandbox`
 */
@Injectable()
export class SquareOauthService extends AuthCodeOauthBaseService {
  protected readonly statePrefix = 'square';
  protected readonly stateSecretEnvVar = 'SQUARE_OAUTH_STATE_SECRET';

  constructor(
    @InjectRepository(Connector, 'read')
    private readonly connectorRead: Repository<Connector>,
    private readonly secretRefService: SecretRefService,
    private readonly events: KFEventEmitterV2,
    private readonly squareToken: SquareTokenService,
    @Inject(IB_REDIS_CLIENT) private readonly redis: Redis,
  ) {
    super();
  }

  protected claimStateNonce(key: string, ttlSeconds: number): Promise<string | null> {
    return this.redis.set(key, '1', 'EX', ttlSeconds, 'NX');
  }

  /**
   * Which Square deployment this svc's application belongs to. Anything other
   * than an explicit `sandbox` is production — a typo must never silently point
   * a sandbox connection at live payment data, and production is the safe
   * reading of an ambiguous value because a sandbox credential simply fails to
   * authenticate there.
   */
  private environment(): SquareEnvironment {
    return this.envOr('SQUARE_ENVIRONMENT') === 'sandbox' ? 'sandbox' : 'production';
  }

  /**
   * Returns true when the deployment has the required Square OAuth env vars set.
   * The web modal calls this to decide whether to show the "Connect with Square"
   * button. SQUARE_ENVIRONMENT is deliberately NOT required — it defaults.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('SQUARE_CLIENT_ID') && this.envOr('SQUARE_CLIENT_SECRET') && this.envOr('SQUARE_OAUTH_STATE_SECRET') && this.envOr('SQUARE_OAUTH_REDIRECT_URI'));
  }

  /** Mints a fresh HMAC-signed state token and returns the Square authorize URL. */
  buildAuthorizeUrl(organizationId: string, userId: string, connectorInstanceId?: string): string {
    this.requireConfigured();

    const state = this.mintState({ organizationId, userId, connectorInstanceId });
    const params = new URLSearchParams({
      client_id: this.envOr('SQUARE_CLIENT_ID')!,
      redirect_uri: this.envOr('SQUARE_OAUTH_REDIRECT_URI')!,
      scope: SQUARE_OAUTH_SCOPES.join(' '),
      // `session=false` forces Square to prompt even when the browser already
      // holds a Square session, so a seller connecting a SECOND account is not
      // silently re-authorized as the first.
      session: 'false',
      state,
    });
    return `${squareApiBase(this.environment())}/oauth2/authorize?${params.toString()}`;
  }

  /**
   * Verifies the state token returned by Square, exchanges the code, records the
   * merchant's primary location, then creates a SecretRef + ConnectorInstance.
   *
   * Returns the new instance id so the callback HTML can postMessage it back to
   * the opener.
   */
  async completeCallback(code: string, state: string): Promise<{ connectorInstanceId: string }> {
    this.requireConfigured();

    const payload = await this.verifyState(state);
    const environment = this.environment();

    const tokens = await this.squareToken.exchangeCode({
      environment,
      clientId: this.envOr('SQUARE_CLIENT_ID')!,
      clientSecret: this.envOr('SQUARE_CLIENT_SECRET')!,
      code,
      redirectUri: this.envOr('SQUARE_OAUTH_REDIRECT_URI')!,
    });

    if (!tokens.merchantId) {
      throw new BadRequestException({
        code: 'SQUARE_OAUTH_NO_MERCHANT',
        message: 'Square did not report a merchant for this authorization. Try connecting again.',
      });
    }

    // Locations are a convenience, not a requirement: a brand-new seller can
    // legitimately have none, and blocking the connection over that would be
    // worse than shipping it with no default location (the payment-link
    // component asks for one explicitly in that case).
    const primary = await this.fetchPrimaryLocation(environment, tokens.accessToken);

    const connector = await this.connectorRead.findOne({ where: { vendor: 'square' } });
    if (!connector) {
      throw new BadRequestException({ code: 'SQUARE_CONNECTOR_NOT_SEEDED' });
    }

    const label = primary?.name ?? tokens.merchantId;

    // Reissue the OAuth SecretRef + repoint the ConnectorInstance in ONE txn so a
    // repoint failure can't strand the instance on the now-inactive old secret
    // (SVC-BUG-244 WS-E follow-up).
    const saved = await reissueOAuthSecretAndUpsertInstance(
      { secretRefService: this.secretRefService, events: this.events },
      {
        organizationId: payload.organizationId,
        userId: payload.userId,
        renews: payload.connectorInstanceId,
        connectorId: connector.connectorId,
        account: { id: tokens.merchantId, storedAs: { merchantId: tokens.merchantId } },
        secretName: `Square OAuth — ${label} (${tokens.merchantId})`,
        secretValue: JSON.stringify({
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          accessTokenExpiresAt: Date.now() + tokens.expiresInSec * 1000,
        }),
        instanceName: `Square — ${label}`,
        authType: ConnectorAuthTypeENUM.SQUARE_OAUTH2,
        metadata: {
          merchantId: tokens.merchantId,
          environment,
          locationId: primary?.id ?? null,
          merchantName: primary?.name ?? null,
        },
        eventSource: 'square-oauth',
      },
    );

    return { connectorInstanceId: saved.connectorInstanceId };
  }

  // ─── Square API helpers ───────────────────────────────────────────────────

  /**
   * Read the seller's primary location, or null when there is none / the call
   * fails.
   *
   * Deliberately swallows the error: this runs AFTER a successful token
   * exchange, so throwing here would discard a perfectly good authorization
   * over a nice-to-have default. The failure is logged, and the user can still
   * set a Location ID on any node that needs one.
   */
  private async fetchPrimaryLocation(environment: SquareEnvironment, accessToken: string): Promise<{ id: string; name: string | null } | null> {
    try {
      const locations = await this.squareToken.listLocations(environment, accessToken);
      return locations[0] ?? null;
    } catch (err) {
      this.logger.warn(`Square location discovery failed after a successful token exchange (continuing without a default location): ${(err as Error).message}`);
      return null;
    }
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'SQUARE_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Square OAuth. Set SQUARE_CLIENT_ID, SQUARE_CLIENT_SECRET, SQUARE_OAUTH_STATE_SECRET, and SQUARE_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
