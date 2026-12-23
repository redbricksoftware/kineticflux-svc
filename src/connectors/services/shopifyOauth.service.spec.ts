import { BadRequestException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { ShopifyOauthService } from './shopifyOauth.service.js';
import { ConnectorAuthTypeENUM, SecretMadeForENUM } from '@kineticflux/shared-dto';
import type { Repository } from 'typeorm';
import type { Connector, ConnectorInstance } from '@kineticflux/shared-dto';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { Redis } from 'ioredis';
import { fakeReissueActive } from '../../../test/helpers/newSecrets.js';

const CLIENT_SECRET = 'shpss_test_client_secret_abc';

const ORG = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const USER = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const SHOP = 'acme.myshopify.com';
const CONNECTOR_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';

const ENV_KEYS = ['SHOPIFY_OAUTH_CLIENT_ID', 'SHOPIFY_OAUTH_CLIENT_SECRET', 'SHOPIFY_OAUTH_STATE_SECRET', 'SHOPIFY_OAUTH_REDIRECT_URI'] as const;
const ENV_BACKUP: Record<string, string | undefined> = {};

function setEnv() {
  for (const k of ENV_KEYS) ENV_BACKUP[k] = process.env[k];
  process.env.SHOPIFY_OAUTH_CLIENT_ID = 'shopify-client-id';
  process.env.SHOPIFY_OAUTH_CLIENT_SECRET = CLIENT_SECRET;
  process.env.SHOPIFY_OAUTH_STATE_SECRET = 'a'.repeat(64);
  process.env.SHOPIFY_OAUTH_REDIRECT_URI = 'https://kineticflux.test/connectors/shopify/oauth/callback';
}

function restoreEnv() {
  for (const k of ENV_KEYS) {
    if (ENV_BACKUP[k] === undefined) delete process.env[k];
    else process.env[k] = ENV_BACKUP[k];
  }
}

function buildSvc(opts: { redisSetResult?: string | null } = {}) {
  const connectorRead = {
    findOne: jest.fn().mockResolvedValue({ connectorId: CONNECTOR_ID, vendor: 'shopify' }),
  } as unknown as Repository<Connector>;

  // NOTE: unlike connectorRead/redis above, these three are NOT cast to their real
  // service/repository types here — that cast (at the declaration site) makes the
  // resulting property types "this"-bound real class methods, which trips
  // @typescript-eslint/unbound-method on every later `expect(x.method)` assertion.
  // Casting only at the constructor call site (below) keeps `instanceWrite.save` /
  // `secretRefService.create` / `events.emit` as plain jest.Mock types for assertions
  // (matches the convention already used in zoomOauth.service.spec.ts).
  const instanceWrite = {
    find: jest.fn<Promise<unknown[]>, []>().mockResolvedValue([]),
    findOne: jest.fn<Promise<unknown>, [unknown]>().mockResolvedValue(null), // default: no existing instance (first-connect INSERT path)
    create: jest.fn<unknown, [Partial<ConnectorInstance>]>().mockImplementation((d: Partial<ConnectorInstance>) => ({ ...d, connectorInstanceId: 'new-shopify-instance-id' })),
    save: jest.fn<Promise<unknown>, [ConnectorInstance]>().mockImplementation((e: ConnectorInstance) => Promise.resolve({ ...e, connectorInstanceId: e.connectorInstanceId ?? 'new-shopify-instance-id' })),
    // SVC-BUG-244 WS-E follow-up: reissue + repoint now run in ONE txn on the instance
    // repo's EntityManager; delegate the em ops to the same findOne/create/save jest.fns.
    manager: {
      transaction: jest.fn((cb: (em: unknown) => Promise<unknown>) =>
        cb({
          find: () => instanceWrite.find(),
          findOne: (_t: unknown, opts: unknown) => instanceWrite.findOne(opts),
          create: (_t: unknown, obj: Partial<ConnectorInstance>) => instanceWrite.create(obj),
          save: (e: ConnectorInstance) => instanceWrite.save(e),
        }),
      ),
    },
  };

  const secretRefService = {
    // OAuth callbacks route the secret through reissueActive (SVC-BUG-244), not create.
    reissueActive: fakeReissueActive(instanceWrite.manager.transaction, { secretRefId: 'new-secret-id' }),
  };

  const events = { emit: jest.fn() };

  const redis = {
    set: jest.fn().mockResolvedValue(opts.redisSetResult !== undefined ? opts.redisSetResult : 'OK'),
  } as unknown as Redis;

  const svc = new ShopifyOauthService(connectorRead, secretRefService as unknown as SecretRefService, events as unknown as KFEventEmitterV2, redis);
  return { svc, connectorRead, instanceWrite, secretRefService, events, redis };
}

/**
 * Reference implementation of Shopify's HMAC message construction, per the
 * official spec: exclude `hmac` (and the legacy `signature`) param, sort the
 * remaining params lexicographically by BYTE order (not locale-aware), join as
 * `key=value&key=value`, HMAC-SHA256 with the client secret, hex digest.
 */
function shopifyHmacRef(params: Record<string, string>, secret = CLIENT_SECRET): string {
  const message = Object.entries(params)
    .filter(([k]) => k !== 'hmac' && k !== 'signature')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  return createHmac('sha256', secret).update(message).digest('hex');
}

function makeService(): ShopifyOauthService {
  return new ShopifyOauthService({} as unknown as Repository<Connector>, {} as unknown as SecretRefService, {} as unknown as KFEventEmitterV2, {} as unknown as Redis);
}

describe('ShopifyOauthService.validateShopifyHmac', () => {
  const service = makeService();

  it('accepts a correctly-signed callback with hmac excluded from the message', () => {
    // Keys deliberately chosen so byte-sort matters (uppercase < lowercase).
    const query: Record<string, string> = {
      code: 'authcode123',
      shop: 'acme.myshopify.com',
      state: 'state-token',
      timestamp: '1700000000',
    };
    const hmac = shopifyHmacRef(query);

    expect(service.validateShopifyHmac({ ...query, hmac }, CLIENT_SECRET)).toBe(true);
  });

  it('rejects a tampered param (e.g. swapped shop)', () => {
    const query: Record<string, string> = {
      code: 'authcode123',
      shop: 'acme.myshopify.com',
      state: 'state-token',
      timestamp: '1700000000',
    };
    const hmac = shopifyHmacRef(query);

    // Attacker tampers the shop AFTER the legit hmac was computed.
    const tampered = { ...query, shop: 'evil.myshopify.com', hmac };
    expect(service.validateShopifyHmac(tampered, CLIENT_SECRET)).toBe(false);
  });

  it('excludes the signature param from the signed message', () => {
    // A `signature` param present in the callback must NOT be folded into the
    // HMAC message — the reference excludes it, so the service must too.
    const query: Record<string, string> = {
      code: 'authcode123',
      shop: 'acme.myshopify.com',
      state: 'state-token',
      timestamp: '1700000000',
    };
    const hmac = shopifyHmacRef(query); // computed WITHOUT signature

    expect(service.validateShopifyHmac({ ...query, signature: 'legacy-sig-should-be-ignored', hmac }, CLIENT_SECRET)).toBe(true);
  });

  it('uses byte-order (not locale-aware) sorting of param keys', () => {
    // Keys that differ between locale collation and byte order. With ASCII byte
    // order, uppercase letters (0x41-0x5A) sort before lowercase (0x61-0x7A);
    // localeCompare typically groups them case-insensitively. If the service
    // used localeCompare, this signed message would differ and validation fail.
    const query: Record<string, string> = {
      Z_upper: 'v1',
      a_lower: 'v2',
      code: 'c',
    };
    const hmac = shopifyHmacRef(query);

    expect(service.validateShopifyHmac({ ...query, hmac }, CLIENT_SECRET)).toBe(true);
  });

  it('returns false when hmac param is missing', () => {
    expect(service.validateShopifyHmac({ code: 'x', shop: 'acme.myshopify.com' }, CLIENT_SECRET)).toBe(false);
  });

  it('returns false on a wrong-length provided hmac (no timingSafeEqual throw)', () => {
    const query: Record<string, string> = { code: 'x', shop: 'acme.myshopify.com' };
    expect(service.validateShopifyHmac({ ...query, hmac: 'short' }, CLIENT_SECRET)).toBe(false);
  });
});

// ─── buildAuthorizeUrl ────────────────────────────────────────────────────────

describe('ShopifyOauthService.buildAuthorizeUrl', () => {
  beforeEach(() => setEnv());
  afterEach(() => restoreEnv());

  it('returns a per-shop Shopify authorize URL with state', () => {
    const { svc } = buildSvc();
    const url = svc.buildAuthorizeUrl(ORG, USER, SHOP);
    expect(url).toMatch(/^https:\/\/acme\.myshopify\.com\/admin\/oauth\/authorize\?/);
    const parsed = new URL(url);
    expect(parsed.searchParams.get('client_id')).toBe('shopify-client-id');
    expect(parsed.searchParams.get('state')).toBeTruthy();
  });

  it('throws SHOPIFY_OAUTH_SHOP_INVALID for a non-myshopify.com domain (SSRF guard)', () => {
    const { svc } = buildSvc();
    // An invalid shop domain must be rejected by the SSRF guard before state mint.
    let caught: unknown;
    try {
      svc.buildAuthorizeUrl(ORG, USER, 'evil.example.com');
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    const response = (caught as BadRequestException).getResponse() as { code: string; message: string };
    expect(response.code).toBe('SHOPIFY_OAUTH_SHOP_INVALID');
    expect(response.message).toContain('*.myshopify.com');
  });

  it('throws SHOPIFY_OAUTH_SHOP_INVALID for an empty shop', () => {
    const { svc } = buildSvc();
    expect(() => svc.buildAuthorizeUrl(ORG, USER, '')).toThrow(BadRequestException);
  });
});

// ─── completeCallback ─────────────────────────────────────────────────────────

describe('ShopifyOauthService.completeCallback', () => {
  beforeEach(() => {
    setEnv();
    jest.restoreAllMocks();
  });
  afterEach(() => {
    restoreEnv();
    jest.restoreAllMocks();
  });

  function makeQuery(code: string, shop: string, stateToken: string, extraParams: Record<string, string> = {}): Record<string, string> {
    const params: Record<string, string> = { code, shop, state: stateToken, timestamp: '1700000000', ...extraParams };
    const hmac = shopifyHmacRef(params);
    return { ...params, hmac };
  }

  it('happy path — valid state + valid Shopify HMAC creates ConnectorInstance and emits connector_instance.created (svc-14-F3)', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({ access_token: 'shpat_test_token', scope: 'read_products,write_products,read_orders' }), { status: 200 }));

    const { svc, instanceWrite, secretRefService, events } = buildSvc();
    const stateUrl = svc.buildAuthorizeUrl(ORG, USER, SHOP);
    const state = new URL(stateUrl).searchParams.get('state')!;
    const query = makeQuery('auth-code-123', SHOP, state);

    const result = await svc.completeCallback('auth-code-123', state, query);

    expect(result.connectorInstanceId).toBeTruthy();
    expect(result.shop).toBe(SHOP);
    expect(secretRefService.reissueActive).toHaveBeenCalledTimes(1);
    expect(instanceWrite.save).toHaveBeenCalledWith(
      expect.objectContaining({
        authType: ConnectorAuthTypeENUM.SHOPIFY_OAUTH2,
        metadata: expect.objectContaining({ shop: SHOP }) as unknown,
      }),
    );
    expect(events.emit).toHaveBeenCalledWith('connector_instance.created', expect.objectContaining({ source: 'shopify-oauth' }));
  });

  it('reconnect (existing instance): routes secret through reissueActive + updates the instance in place (no 500) — SVC-BUG-244/245', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({ access_token: 'shpat_reconnect_token', scope: 'read_products' }), { status: 200 }));

    const { svc, instanceWrite, secretRefService, events } = buildSvc();
    // Simulate a prior connect: an instance already exists for (org, shop).
    instanceWrite.find.mockResolvedValue([
      { connectorId: CONNECTOR_ID, connectorInstanceId: 'existing-shopify-id', secretRefId: 'old-secret-id', secretRef: { madeFor: SecretMadeForENUM.OAUTH }, name: `Shopify — ${SHOP}`, metadata: { oauthAccountId: SHOP } },
    ]);
    const state = new URL(svc.buildAuthorizeUrl(ORG, USER, SHOP)).searchParams.get('state')!;
    const query = makeQuery('auth-code-123', SHOP, state);

    const result = await svc.completeCallback('auth-code-123', state, query);

    // Secret rotated atomically via reissueActive; instance UPDATED in place —
    // never a second INSERT that would collide on UQ_connector_instances_org_name.
    expect(secretRefService.reissueActive).toHaveBeenCalledTimes(1);
    expect(instanceWrite.create).not.toHaveBeenCalled();
    expect(events.emit).toHaveBeenCalledWith('connector_instance.updated', expect.objectContaining({ source: 'shopify-oauth' }));
    expect(result.connectorInstanceId).toBe('existing-shopify-id');
  });

  it('rejects missing Shopify hmac with SHOPIFY_OAUTH_HMAC_MISSING', async () => {
    const { svc } = buildSvc();
    const stateUrl = svc.buildAuthorizeUrl(ORG, USER, SHOP);
    const state = new URL(stateUrl).searchParams.get('state')!;
    // Query params without hmac field.
    const query: Record<string, string> = { code: 'c', shop: SHOP, state, timestamp: '1700000000' };

    await expect(svc.completeCallback('c', state, query)).rejects.toMatchObject({
      response: { code: 'SHOPIFY_OAUTH_HMAC_MISSING' },
    });
  });

  it('rejects invalid Shopify HMAC with SHOPIFY_OAUTH_HMAC_INVALID', async () => {
    const { svc } = buildSvc();
    const stateUrl = svc.buildAuthorizeUrl(ORG, USER, SHOP);
    const state = new URL(stateUrl).searchParams.get('state')!;
    // Provide a syntactically valid but wrong HMAC.
    const query: Record<string, string> = { code: 'c', shop: SHOP, state, timestamp: '1700000000', hmac: 'a'.repeat(64) };

    await expect(svc.completeCallback('c', state, query)).rejects.toMatchObject({
      response: { code: 'SHOPIFY_OAUTH_HMAC_INVALID' },
    });
  });

  it('rejects a replayed state (Redis NX returns null) — state is checked before Shopify HMAC', async () => {
    // verifyState() consumes the nonce BEFORE the Shopify HMAC check, so
    // OAUTH_STATE_REPLAYED fires even when the Shopify HMAC would be valid.
    const { svc, redis } = buildSvc();
    const stateUrl = svc.buildAuthorizeUrl(ORG, USER, SHOP);
    const state = new URL(stateUrl).searchParams.get('state')!;
    // Configure the Redis mock to simulate a nonce already claimed (NX failed).
    // buildAuthorizeUrl doesn't touch Redis — only completeCallback does.
    (redis.set as jest.Mock).mockResolvedValue(null);
    const query = makeQuery('code', SHOP, state);

    await expect(svc.completeCallback('code', state, query)).rejects.toMatchObject({
      response: { code: 'OAUTH_STATE_REPLAYED' },
    });
  });
});
