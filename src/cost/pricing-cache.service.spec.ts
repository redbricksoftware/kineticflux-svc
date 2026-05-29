import { Logger } from '@nestjs/common';
import { PricingCacheService } from './pricing-cache.service.js';
import { TokenSvcClient } from './token-svc.client.js';
import { BOOTSTRAP_PRICING } from './pricing-table.js';

function makeClient(snapshot: Record<string, { inputPerMtok: number; outputPerMtok: number }> | Error): TokenSvcClient {
  return {
    isConfigured: () => true,
    fetchCatalogSnapshot: jest.fn(async () => {
      if (snapshot instanceof Error) throw snapshot;
      return { modelsBySlug: snapshot };
    }),
  } as unknown as TokenSvcClient;
}

describe('PricingCacheService', () => {
  beforeAll(() => {
    Logger.overrideLogger([]);
  });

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

  it('refreshes on the configured TTL interval', async () => {
    jest.useFakeTimers();
    let payload: Record<string, { inputPerMtok: number; outputPerMtok: number }> = { m1: { inputPerMtok: 1, outputPerMtok: 1 } };
    const client = {
      isConfigured: () => true,
      fetchCatalogSnapshot: jest.fn(async () => ({ modelsBySlug: payload })),
    } as unknown as TokenSvcClient;

    const cache = new PricingCacheService(client, { ttlMs: 1000 });
    await cache.onModuleInit();
    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 1, outputPerMtok: 1 });

    payload = { m1: { inputPerMtok: 2, outputPerMtok: 2 } };

    await jest.advanceTimersByTimeAsync(1000);
    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 2, outputPerMtok: 2 });

    await jest.advanceTimersByTimeAsync(1000);
    expect(client.fetchCatalogSnapshot).toHaveBeenCalledTimes(3); // boot + 2 ticks

    await cache.onModuleDestroy();
    jest.useRealTimers();
  });

  it('keeps the last good snapshot when a periodic refresh fails (fail-stale)', async () => {
    jest.useFakeTimers();
    let mode: 'ok' | 'fail' = 'ok';
    const client = {
      isConfigured: () => true,
      fetchCatalogSnapshot: jest.fn(async () => {
        if (mode === 'fail') throw new Error('network down');
        return { modelsBySlug: { m1: { inputPerMtok: 7, outputPerMtok: 7 } } };
      }),
    } as unknown as TokenSvcClient;

    const cache = new PricingCacheService(client, { ttlMs: 1000 });
    await cache.onModuleInit();
    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 7, outputPerMtok: 7 });

    mode = 'fail';
    await jest.advanceTimersByTimeAsync(1000);

    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 7, outputPerMtok: 7 }); // last good preserved
    await cache.onModuleDestroy();
    jest.useRealTimers();
  });

  it('clears the interval on module destroy', async () => {
    jest.useFakeTimers();
    const client = {
      isConfigured: () => true,
      fetchCatalogSnapshot: jest.fn(async () => ({ modelsBySlug: {} })),
    } as unknown as TokenSvcClient;
    const cache = new PricingCacheService(client, { ttlMs: 1000 });
    await cache.onModuleInit();

    await cache.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(5000);
    expect(client.fetchCatalogSnapshot).toHaveBeenCalledTimes(1); // only the boot call
    jest.useRealTimers();
  });

  it('short-circuits to BOOTSTRAP and skips the timer when client is unconfigured (empty TOKEN_SVC_ORG_KEY)', async () => {
    jest.useFakeTimers();
    const fetch = jest.fn();
    const client = {
      isConfigured: () => false,
      fetchCatalogSnapshot: fetch,
    } as unknown as TokenSvcClient;

    const cache = new PricingCacheService(client, { ttlMs: 1000 });
    await cache.onModuleInit();

    expect(fetch).not.toHaveBeenCalled();
    expect(cache.lookup('claude-opus-4-7')).toEqual(BOOTSTRAP_PRICING['claude-opus-4-7']);

    await jest.advanceTimersByTimeAsync(5000);
    expect(fetch).not.toHaveBeenCalled(); // no periodic ticks

    await cache.onModuleDestroy();
    jest.useRealTimers();
  });
});
