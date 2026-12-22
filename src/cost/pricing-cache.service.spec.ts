import { Logger } from '@nestjs/common';
import { PricingCacheService } from './pricing-cache.service.js';
import { TokenSvcClient } from './token-svc.client.js';
import { BOOTSTRAP_PRICING } from './pricing-table.js';

function makeClient(snapshot: Record<string, { inputPerMtok: number; outputPerMtok: number }> | Error): TokenSvcClient {
  return {
    isConfigured: () => true,
    fetchCatalogSnapshot: jest.fn(() => {
      if (snapshot instanceof Error) return Promise.reject(snapshot);
      return Promise.resolve({ modelsBySlug: snapshot });
    }),
  } as unknown as TokenSvcClient;
}

describe('PricingCacheService', () => {
  beforeAll(() => {
    Logger.overrideLogger([]);
  });

  it('on boot, populates from token-svc and serves lookups against the live snapshot', async () => {
    const client = makeClient({
      'claude-opus-5-6': { inputPerMtok: 99, outputPerMtok: 99 },
    });
    const cache = new PricingCacheService(client, { ttlMs: 60_000 });
    await cache.onModuleInit();

    expect(cache.lookup('claude-opus-5-6')).toEqual({ inputPerMtok: 99, outputPerMtok: 99 });
    expect(cache.isKnown('claude-opus-5-6')).toBe(true);
    expect(cache.lookup('claude-foo')).toBeNull();
    expect(cache.list()).toEqual([{ id: 'claude-opus-5-6', inputPerMtok: 99, outputPerMtok: 99 }]);

    cache.onModuleDestroy();
  });

  it('on boot, falls back to BOOTSTRAP_PRICING if token-svc is unreachable', async () => {
    const client = makeClient(new Error('ECONNREFUSED'));
    const cache = new PricingCacheService(client, { ttlMs: 60_000 });
    await cache.onModuleInit();

    expect(cache.lookup('claude-opus-5-6')).toEqual(BOOTSTRAP_PRICING['claude-opus-5-6']);
    expect(cache.isKnown('claude-haiku-5-5')).toBe(true);

    cache.onModuleDestroy();
  });

  it('refreshes on the configured TTL interval', async () => {
    jest.useFakeTimers();
    let payload: Record<string, { inputPerMtok: number; outputPerMtok: number }> = { m1: { inputPerMtok: 1, outputPerMtok: 1 } };
    const fetchSnapshot = jest.fn(() => Promise.resolve({ modelsBySlug: payload }));
    const client = {
      isConfigured: () => true,
      fetchCatalogSnapshot: fetchSnapshot,
    } as unknown as TokenSvcClient;

    const cache = new PricingCacheService(client, { ttlMs: 1000 });
    await cache.onModuleInit();
    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 1, outputPerMtok: 1 });

    payload = { m1: { inputPerMtok: 2, outputPerMtok: 2 } };

    await jest.advanceTimersByTimeAsync(1000);
    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 2, outputPerMtok: 2 });

    await jest.advanceTimersByTimeAsync(1000);
    expect(fetchSnapshot).toHaveBeenCalledTimes(3); // boot + 2 ticks

    cache.onModuleDestroy();
    jest.useRealTimers();
  });

  it('keeps the last good snapshot when a periodic refresh fails (fail-stale)', async () => {
    jest.useFakeTimers();
    let mode: 'ok' | 'fail' = 'ok';
    const client = {
      isConfigured: () => true,
      fetchCatalogSnapshot: jest.fn(() => {
        if (mode === 'fail') return Promise.reject(new Error('network down'));
        return Promise.resolve({ modelsBySlug: { m1: { inputPerMtok: 7, outputPerMtok: 7 } } });
      }),
    } as unknown as TokenSvcClient;

    const cache = new PricingCacheService(client, { ttlMs: 1000 });
    await cache.onModuleInit();
    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 7, outputPerMtok: 7 });

    mode = 'fail';
    await jest.advanceTimersByTimeAsync(1000);

    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 7, outputPerMtok: 7 }); // last good preserved
    cache.onModuleDestroy();
    jest.useRealTimers();
  });

  // SVC-BUG-278: a successful-but-EMPTY catalog must be treated as fail-stale,
  // not as the new truth — otherwise every model's price silently reads $0
  // platform-wide until the next non-empty refresh.
  it('keeps the last good snapshot when a refresh returns an EMPTY catalog', async () => {
    jest.useFakeTimers();
    let payload: Record<string, { inputPerMtok: number; outputPerMtok: number }> = { m1: { inputPerMtok: 7, outputPerMtok: 7 } };
    const client = {
      isConfigured: () => true,
      fetchCatalogSnapshot: jest.fn(() => Promise.resolve({ modelsBySlug: payload })),
    } as unknown as TokenSvcClient;

    const cache = new PricingCacheService(client, { ttlMs: 1000 });
    await cache.onModuleInit();
    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 7, outputPerMtok: 7 });

    payload = {}; // token-svc 200s with an empty catalog
    await jest.advanceTimersByTimeAsync(1000);

    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 7, outputPerMtok: 7 }); // NOT wiped
    expect(cache.isKnown('m1')).toBe(true);
    expect(cache.list()).toHaveLength(1);

    // ...and it still recovers once the catalog comes back non-empty.
    payload = { m1: { inputPerMtok: 9, outputPerMtok: 9 } };
    await jest.advanceTimersByTimeAsync(1000);
    expect(cache.lookup('m1')).toEqual({ inputPerMtok: 9, outputPerMtok: 9 });

    cache.onModuleDestroy();
    jest.useRealTimers();
  });

  it('on boot, falls back to BOOTSTRAP_PRICING when token-svc returns an EMPTY catalog', async () => {
    const client = makeClient({});
    const cache = new PricingCacheService(client, { ttlMs: 60_000 });
    await cache.onModuleInit();

    // Previously the boot path skipped BOOTSTRAP entirely for an empty 200,
    // leaving lookup() null for every model.
    expect(cache.lookup('claude-opus-5-6')).toEqual(BOOTSTRAP_PRICING['claude-opus-5-6']);
    expect(cache.isKnown('claude-haiku-5-5')).toBe(true);

    cache.onModuleDestroy();
  });

  it('clears the interval on module destroy', async () => {
    jest.useFakeTimers();
    const fetchSnapshot = jest.fn(() => Promise.resolve({ modelsBySlug: {} }));
    const client = {
      isConfigured: () => true,
      fetchCatalogSnapshot: fetchSnapshot,
    } as unknown as TokenSvcClient;
    const cache = new PricingCacheService(client, { ttlMs: 1000 });
    await cache.onModuleInit();

    cache.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetchSnapshot).toHaveBeenCalledTimes(1); // only the boot call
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
    expect(cache.lookup('claude-opus-5-6')).toEqual(BOOTSTRAP_PRICING['claude-opus-5-6']);

    await jest.advanceTimersByTimeAsync(5000);
    expect(fetch).not.toHaveBeenCalled(); // no periodic ticks

    cache.onModuleDestroy();
    jest.useRealTimers();
  });
});
