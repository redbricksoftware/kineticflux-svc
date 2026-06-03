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
  shop: string;
  nonce: string;
  expiresAt: number;
}

interface ShopifyOAuthTokenResponse {
  access_token?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

const STATE_TTL_MS = 10 * 60 * 1000; // 10 min

// Shopify shop domain regex — security review finding §3. Rejects anything
// that isn't a *.myshopify.com domain to prevent SSRF via crafted shop values.
// Must be validated in BOTH svc (here) AND runner makeShopifyRestClient().
const SHOPIFY_SHOP_RE = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.myshopify\.com$/;

/**
 * Server-side confidential Shopify OAuth2 flow — no PKCE (security review §1).
 *
 * Unlike Zendesk's per-tenant OAuth (subdomain-keyed endpoints), Shopify uses
 * per-shop endpoints. The shop domain is validated, embedded in the HMAC-signed
 * state payload, and re-read from the verified state at callback time (security
 * review §4 — shop from state only, never from req.query.shop).
 *
 * Additionally Shopify signs the callback with a proprietary `hmac` query
 * parameter. After verifying our state HMAC, we perform Shopify's HMAC check:
 * remove BOTH `hmac` and the legacy `signature` param, sort the remaining keys
 * in BYTE (lexicographic) order, join as `key=value&key=value`, compute
 * HMAC-SHA256(clientSecret, sortedParams), compare with timingSafeEqual
 * (security review §2 / sec C2).
 *
 * Tokens are permanent — no refresh token, no expiry (security review §5).
 * Store only `{ accessToken }` in Vault; shop lives on ConnectorInstance.metadata.
 *
 * Scopes: read_products, write_products, read_orders
 */
@Injectable()
export class ShopifyOauthService {
  private readonly logger = new Logger(ShopifyOauthService.name);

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
   * Returns true when the deployment has the SHOPIFY_OAUTH_CLIENT_ID/SECRET +
   * SHOPIFY_OAUTH_STATE_SECRET + SHOPIFY_OAUTH_REDIRECT_URI env vars set.
   * The web modal calls this to decide whether to show the "Connect with
   * Shopify" button.
   */
  isConfigured(): boolean {
    return Boolean(this.envOr('SHOPIFY_OAUTH_CLIENT_ID') && this.envOr('SHOPIFY_OAUTH_CLIENT_SECRET') && this.envOr('SHOPIFY_OAUTH_STATE_SECRET') && this.envOr('SHOPIFY_OAUTH_REDIRECT_URI'));
  }

  /**
   * Validates the shop domain, mints a fresh HMAC-signed state token (including
   * shop), and builds the per-shop Shopify authorize URL.
   *
   * Security review §4: shop is embedded in state, NOT passed through unverified
   * query params at callback time.
   */
  buildAuthorizeUrl(organizationId: string, userId: string, shop: string): string {
    this.requireConfigured();

    if (!shop || !SHOPIFY_SHOP_RE.test(shop)) {
      throw new BadRequestException({
        code: 'SHOPIFY_OAUTH_SHOP_INVALID',
        message: `Invalid Shopify shop domain "${shop}". Must match *.myshopify.com.`,
      });
    }

    const state = this.mintState({ organizationId, userId, shop });
    const params = new URLSearchParams({
      client_id: this.envOr('SHOPIFY_OAUTH_CLIENT_ID')!,
      scope: 'read_products,write_products,read_orders',
      redirect_uri: this.envOr('SHOPIFY_OAUTH_REDIRECT_URI')!,
      state,
    });
    return `https://${shop}/admin/oauth/authorize?${params.toString()}`;
  }

  /**
   * Verifies our state HMAC + Redis single-use, then validates Shopify's
   * proprietary HMAC on the callback query params, then exchanges the code for
   * an access token. Creates SecretRef + ConnectorInstance.
   *
   * Security review §2: Shopify HMAC verified AFTER state HMAC.
   * Security review §4: shop extracted from verified state, not from query.
   *
   * @param code   OAuth code from Shopify callback
   * @param state  Our HMAC-signed state token
   * @param query  Full callback query params (for Shopify HMAC validation)
   */
  async completeCallback(code: string, state: string, query: Record<string, string | undefined>): Promise<{ connectorInstanceId: string; shop: string }> {
    this.requireConfigured();

    // Step 1: verify our state HMAC and consume nonce (single-use).
    const payload = await this.verifyState(state);

    // Step 2: verify Shopify's proprietary HMAC on the callback query params.
    const shopifyHmac = query.hmac;
    if (!shopifyHmac) {
      throw new BadRequestException({ code: 'SHOPIFY_OAUTH_HMAC_MISSING', message: 'Shopify hmac query param missing' });
    }
    const shopifyHmacValid = this.validateShopifyHmac(query, this.envOr('SHOPIFY_OAUTH_CLIENT_SECRET')!);
    if (!shopifyHmacValid) {
      throw new BadRequestException({ code: 'SHOPIFY_OAUTH_HMAC_INVALID', message: 'Shopify HMAC validation failed' });
    }

    // Step 3: extract shop from verified state (security review §4).
    const { shop } = payload;

    // Step 4: exchange code for access token.
    const tokens = await this.exchangeCode(code, shop);

    if (tokens.error || !tokens.access_token) {
      throw new BadRequestException({
        code: 'SHOPIFY_OAUTH_EXCHANGE_FAILED',
        message: tokens.error_description ?? tokens.error ?? 'Shopify rejected the OAuth code.',
      });
    }

    const connector = await this.connectorRead.findOne({ where: { vendor: 'shopify' } });
    if (!connector) {
      throw new BadRequestException({ code: 'SHOPIFY_CONNECTOR_NOT_SEEDED' });
    }

    // Step 5: create SecretRef carrying only the access token (security review §5).
    const secretName = `Shopify OAuth — ${shop}`;
    const secret = await this.secretRefService.create(
      payload.organizationId,
      {
        name: secretName,
        kind: SecretKindENUM.GENERIC,
        value: JSON.stringify({ accessToken: tokens.access_token }),
      },
      payload.userId,
    );

    // Step 6: create ConnectorInstance — shop in metadata, access token in Vault.
    const instance = this.instanceWrite.create({
      organizationId: payload.organizationId,
      connectorId: connector.connectorId,
      name: `Shopify — ${shop}`,
      secretRefId: secret.secretRefId,
      authType: ConnectorAuthTypeENUM.SHOPIFY_OAUTH2,
      enabled: true,
      metadata: {
        shop,
        grantedScopes: (tokens.scope ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      },
    });
    const saved = await this.instanceWrite.save(instance);

    this.events.emit('connectorInstance.created', {
      organizationId: payload.organizationId,
      connectorInstanceId: saved.connectorInstanceId,
      actorUserId: payload.userId,
      source: 'shopify-oauth',
    });

    return { connectorInstanceId: saved.connectorInstanceId, shop };
  }

  // ─── Shopify HMAC validation ──────────────────────────────────────────────

  /**
   * Validate Shopify's proprietary callback HMAC (security review §2).
   *
   * Algorithm (Shopify spec):
   * 1. Remove BOTH the `hmac` key and the legacy `signature` key from the
   *    query params (neither is part of the signed message).
   * 2. Sort remaining params lexicographically by key in BYTE order — NOT
   *    `localeCompare`, which is locale/case-aware and produces a different
   *    ordering (e.g. would group `Z_x` next to `a_x`), yielding a wrong
   *    message and silently failing every uppercase-keyed callback.
   * 3. Join as `key=value&key=value`
   * 4. Compute HMAC-SHA256(clientSecret, sortedParams)
   * 5. Compare with timingSafeEqual
   */
  validateShopifyHmac(query: Record<string, string | undefined>, clientSecret: string): boolean {
    const providedHmac = query.hmac;
    if (!providedHmac) return false;

    // Build sorted param string excluding the hmac + signature keys. Byte-order
    // sort (a < b ? -1 : a > b ? 1 : 0), matching Shopify's reference.
    const sortedParams = Object.entries(query)
      .filter(([key]) => key !== 'hmac' && key !== 'signature')
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, value]) => `${key}=${value ?? ''}`)
      .join('&');

    const computed = createHmac('sha256', clientSecret).update(sortedParams).digest('hex');

    const computedBuf = Buffer.from(computed);
    const providedBuf = Buffer.from(providedHmac);

    if (computedBuf.length !== providedBuf.length) return false;
    return timingSafeEqual(computedBuf, providedBuf);
  }

  // ─── State token helpers ──────────────────────────────────────────────────

  private mintState(input: { organizationId: string; userId: string; shop: string }): string {
    const payload: StatePayload = {
      organizationId: input.organizationId,
      userId: input.userId,
      shop: input.shop,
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
    if (typeof payload.shop !== 'string' || !payload.shop) {
      throw new BadRequestException({ code: 'OAUTH_STATE_INVALID', message: 'state payload missing shop' });
    }
    if (payload.expiresAt < Date.now()) {
      throw new BadRequestException({ code: 'OAUTH_STATE_EXPIRED' });
    }

    // Single-use state enforcement (matches Zendesk/Google pattern).
    const ttlSeconds = Math.ceil(STATE_TTL_MS / 1000);
    const claim = await this.redis.set(`kf:oauth:shopify:state:${payload.nonce}`, '1', 'EX', ttlSeconds, 'NX');
    if (claim === null) {
      throw new BadRequestException({ code: 'OAUTH_STATE_REPLAYED', message: 'state already consumed' });
    }
    return payload;
  }

  private hmac(input: string): string {
    return createHmac('sha256', this.envOr('SHOPIFY_OAUTH_STATE_SECRET')!).update(input).digest('hex');
  }

  // ─── Shopify API helpers ──────────────────────────────────────────────────

  private async exchangeCode(code: string, shop: string): Promise<ShopifyOAuthTokenResponse> {
    const body = {
      client_id: this.envOr('SHOPIFY_OAUTH_CLIENT_ID')!,
      client_secret: this.envOr('SHOPIFY_OAUTH_CLIENT_SECRET')!,
      code,
    };

    const resp = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      this.logger.warn(`Shopify /admin/oauth/access_token returned HTTP ${resp.status} for shop "${shop}"`);
      throw new BadRequestException({
        code: 'SHOPIFY_OAUTH_EXCHANGE_FAILED',
        message: `Shopify returned HTTP ${resp.status}`,
      });
    }
    return (await resp.json()) as ShopifyOAuthTokenResponse;
  }

  // ─── Env helpers ──────────────────────────────────────────────────────────

  private envOr(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
  }

  private requireConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException({
        code: 'SHOPIFY_OAUTH_NOT_CONFIGURED',
        message: 'This deployment has not configured Shopify OAuth. Set SHOPIFY_OAUTH_CLIENT_ID, SHOPIFY_OAUTH_CLIENT_SECRET, SHOPIFY_OAUTH_STATE_SECRET, and SHOPIFY_OAUTH_REDIRECT_URI.',
      });
    }
  }
}
