import { TokenSvcClient } from './token-svc.client.js';

describe('TokenSvcClient.fetchCatalogSnapshot', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetch(responses: Record<string, unknown>) {
    globalThis.fetch = jest.fn((input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : input instanceof URL ? input.href : input;
      for (const [suffix, body] of Object.entries(responses)) {
        if (url.endsWith(suffix)) {
          return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
        }
      }
      return Promise.reject(new Error(`unexpected fetch: ${url}`));
    });
  }

  it('fetches LLMs, then models per LLM, and converts microCentsPerToken to USD/Mtok', async () => {
    mockFetch({
      '/v1/catalog/llms': {
        items: [{ id: 'llm1', slug: 'anthropic', displayName: 'Anthropic', createdAt: 'x', updatedAt: 'x' }],
        nextCursor: null,
      },
      '/v1/catalog/models?llm=anthropic': {
        items: [
          {
            id: 'm1',
            llmId: 'llm1',
            slug: 'claude-opus-5-6',
            displayName: 'Claude Opus 5.6',
            isActive: true,
            retiredAt: null,
            currentPrice: {
              inputMicroCentsPerToken: '500',
              outputMicroCentsPerToken: '2500',
              cacheWriteMicroCentsPerToken: '0',
              cacheReadMicroCentsPerToken: '0',
              effectiveFrom: 'x',
              effectiveTo: null,
            },
            llm: { id: 'llm1', slug: 'anthropic', displayName: 'Anthropic' },
          },
        ],
        nextCursor: null,
      },
    });

    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'test-key', adminKey: '', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();

    // Zero-valued cache fields → undefined on the parsed ModelPricing (the
    // ?? fallback in CostCalculator handles it as base-rate billing).
    expect(snap.modelsBySlug).toEqual({
      'claude-opus-5-6': { inputPerMtok: 5, outputPerMtok: 25 },
    });
  });

  it('parses non-zero cache pricing fields and translates wire name cacheWrite → internal cacheCreation', async () => {
    mockFetch({
      '/v1/catalog/llms': { items: [{ id: 'llm1', slug: 'anthropic', displayName: 'Anthropic', createdAt: 'x', updatedAt: 'x' }], nextCursor: null },
      '/v1/catalog/models?llm=anthropic': {
        items: [
          {
            slug: 'claude-sonnet-5-6',
            isActive: true,
            currentPrice: {
              inputMicroCentsPerToken: '300',
              outputMicroCentsPerToken: '1500',
              cacheWriteMicroCentsPerToken: '375',
              cacheReadMicroCentsPerToken: '30',
            },
          },
        ],
        nextCursor: null,
      },
    });

    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', adminKey: '', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();

    expect(snap.modelsBySlug['claude-sonnet-5-6']).toEqual({
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheCreationPerMtok: 3.75,
      cacheReadPerMtok: 0.3,
    });
  });

  it('OpenAI-style row: cache-read present, cache-write zero → only cacheReadPerMtok set', async () => {
    mockFetch({
      '/v1/catalog/llms': { items: [{ id: 'llm1', slug: 'openai', displayName: 'OpenAI', createdAt: 'x', updatedAt: 'x' }], nextCursor: null },
      '/v1/catalog/models?llm=openai': {
        items: [
          {
            slug: 'gpt-6.2-sol',
            isActive: true,
            currentPrice: {
              inputMicroCentsPerToken: '125',
              outputMicroCentsPerToken: '1000',
              cacheWriteMicroCentsPerToken: '0',
              cacheReadMicroCentsPerToken: '13',
            },
          },
        ],
        nextCursor: null,
      },
    });

    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', adminKey: '', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();

    expect(snap.modelsBySlug['gpt-6.2-sol']).toEqual({
      inputPerMtok: 1.25,
      outputPerMtok: 10,
      cacheReadPerMtok: 0.13,
    });
    expect(snap.modelsBySlug['gpt-6.2-sol'].cacheCreationPerMtok).toBeUndefined();
  });

  it('skips inactive models and models with no currentPrice', async () => {
    mockFetch({
      '/v1/catalog/llms': { items: [{ id: 'llm1', slug: 'anthropic', displayName: 'Anthropic', createdAt: 'x', updatedAt: 'x' }], nextCursor: null },
      '/v1/catalog/models?llm=anthropic': {
        items: [
          {
            slug: 'retired-model',
            isActive: false,
            currentPrice: { inputMicroCentsPerToken: '999', outputMicroCentsPerToken: '999', cacheWriteMicroCentsPerToken: '0', cacheReadMicroCentsPerToken: '0' },
          },
          {
            slug: 'unpriced-model',
            isActive: true,
            currentPrice: null,
          },
          {
            slug: 'claude-haiku-5-5',
            isActive: true,
            currentPrice: { inputMicroCentsPerToken: '100', outputMicroCentsPerToken: '500', cacheWriteMicroCentsPerToken: '0', cacheReadMicroCentsPerToken: '0' },
          },
        ],
        nextCursor: null,
      },
    });

    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', adminKey: '', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();

    expect(Object.keys(snap.modelsBySlug)).toEqual(['claude-haiku-5-5']);
    expect(snap.modelsBySlug['claude-haiku-5-5']).toEqual({ inputPerMtok: 1, outputPerMtok: 5 });
  });

  it('throws when token-svc returns non-2xx', async () => {
    globalThis.fetch = jest.fn(() => Promise.resolve(new Response('forbidden', { status: 403 })));
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', adminKey: '', timeoutMs: 5000 });
    await expect(client.fetchCatalogSnapshot()).rejects.toThrow('returned 403');
  });

  // A bare array (the pre-fix, out-of-spec shape) must NOT silently parse —
  // regression guard for "do not keep bare-array tolerance". `.items` is
  // undefined on a bare array, so `.items.map` throws instead of quietly
  // returning zero models.
  it('does NOT tolerate a bare array — a response with no {items} envelope throws rather than silently returning zero models', async () => {
    mockFetch({ '/v1/catalog/llms': [{ id: 'llm1', slug: 'anthropic', displayName: 'Anthropic' }] });
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', adminKey: '', timeoutMs: 5000 });
    await expect(client.fetchCatalogSnapshot()).rejects.toThrow();
  });
});

describe('TokenSvcClient auth header selection', () => {
  let originalFetch: typeof fetch;
  let capturedHeaders: Record<string, string> | undefined;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    capturedHeaders = undefined;
    globalThis.fetch = jest.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders = init?.headers as Record<string, string>;
      return Promise.resolve(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 }));
    });
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends `Authorization: Bearer <orgKey>` when an org key is configured', async () => {
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'tok_live_abc', adminKey: '', timeoutMs: 5000 });
    await client.fetchCatalogSnapshot();
    expect(capturedHeaders).toMatchObject({ Authorization: 'Bearer tok_live_abc' });
    expect(capturedHeaders).not.toHaveProperty('X-Admin-Key');
    // token-svc's guard never reads this header at all — must never be sent.
    expect(capturedHeaders).not.toHaveProperty('X-Org-Key');
  });

  // The fix under test: TOKEN_SVC_ORG_KEY empty must no longer strand the
  // refresh timer when svc already holds a working admin key.
  it('falls back to `X-Admin-Key: <adminKey>` when no org key is configured', async () => {
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: '', adminKey: 'admin-secret', timeoutMs: 5000 });
    await client.fetchCatalogSnapshot();
    expect(capturedHeaders).toMatchObject({ 'X-Admin-Key': 'admin-secret' });
    expect(capturedHeaders).not.toHaveProperty('Authorization');
  });

  // Negative control for the two tests above: prefers org key over admin key
  // when both are set, proving the fallback only kicks in when org key is
  // truly absent rather than the client picking admin key unconditionally.
  it('prefers the org key over the admin key when both are configured', async () => {
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'tok_live_abc', adminKey: 'admin-secret', timeoutMs: 5000 });
    await client.fetchCatalogSnapshot();
    expect(capturedHeaders).toMatchObject({ Authorization: 'Bearer tok_live_abc' });
    expect(capturedHeaders).not.toHaveProperty('X-Admin-Key');
  });

  it('isConfigured() is true when only the admin key is set', () => {
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: '', adminKey: 'admin-secret', timeoutMs: 5000 });
    expect(client.isConfigured()).toBe(true);
  });

  it('isConfigured() is false when neither key is set', () => {
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: '', adminKey: '', timeoutMs: 5000 });
    expect(client.isConfigured()).toBe(false);
  });

  it('rejects with a clear error when neither key is configured (no silent empty-header request)', async () => {
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: '', adminKey: '', timeoutMs: 5000 });
    await expect(client.fetchCatalogSnapshot()).rejects.toThrow(/neither TOKEN_SVC_ORG_KEY nor TOKEN_SVC_ADMIN_KEY/);
  });
});
