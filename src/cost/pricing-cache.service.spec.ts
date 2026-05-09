import { Logger } from '@nestjs/common';
import { PricingCacheService } from './pricing-cache.service';
import { TokenSvcClient } from './token-svc.client';
import { BOOTSTRAP_PRICING } from './pricing-table';

function makeClient(snapshot: Record<string, { inputPerMtok: number; outputPerMtok: number }> | Error): TokenSvcClient {
  return {
    fetchCatalogSnapshot: jest.fn(async () => {
      if (snapshot instanceof Error) throw snapshot;
      return { modelsBySlug: snapshot };
    }),
  } as unknown as TokenSvcClient;
}

describe('PricingCacheService', () => {
  beforeAll(() => { Logger.overrideLogger([]); });

  it('on boot, populates from token-svc and serves lookups against the live snapshot', async () => {
    const client = makeClient({
      'claude-opus-4-7': { inputPerMtok: 99, outputPerMtok: 99 },
    });
    const cache = new PricingCacheService(client, { ttlMs: 60_000 });
    await cache.onModuleInit();

    expect(cache.lookup('claude-opus-4-7')).toEqual({ inputPerMtok: 99, outputPerMtok: 99 });
    expect(cache.isKnown('claude-opus-4-7')).toBe(true);
    expect(cache.lookup('claude-foo')).toBeNull();
    expect(cache.list()).toEqual([{ id: 'claude-opus-4-7', inputPerMtok: 99, outputPerMtok: 99 }]);

    await cache.onModuleDestroy();
  });

  it('on boot, falls back to BOOTSTRAP_PRICING if token-svc is unreachable', async () => {
    const client = makeClient(new Error('ECONNREFUSED'));
    const cache = new PricingCacheService(client, { ttlMs: 60_000 });
    await cache.onModuleInit();

    expect(cache.lookup('claude-opus-4-7')).toEqual(BOOTSTRAP_PRICING['claude-opus-4-7']);
    expect(cache.isKnown('claude-haiku-4-5')).toBe(true);

    await cache.onModuleDestroy();
  });
});
