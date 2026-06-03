import { createHmac } from 'node:crypto';
import { ShopifyOauthService } from './shopifyOauth.service.js';
import type { Repository } from 'typeorm';
import type { Connector, ConnectorInstance, SecretRef } from '@kineticflux/shared-dto';
import type { SecretRefService } from '../../secretRefs/services/secretRef.service.js';
import type { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import type { Redis } from 'ioredis';

const CLIENT_SECRET = 'shpss_test_client_secret_abc';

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
  return new ShopifyOauthService({} as unknown as Repository<Connector>, {} as unknown as Repository<ConnectorInstance>, {} as unknown as Repository<SecretRef>, {} as unknown as SecretRefService, {} as unknown as KFEventEmitterV2, {} as unknown as Redis);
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
