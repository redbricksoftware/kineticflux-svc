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
      '/v1/catalog/llms': [{ id: 'llm1', slug: 'anthropic', displayName: 'Anthropic', createdAt: 'x', updatedAt: 'x' }],
      '/v1/catalog/models?llm=anthropic': [
        {
          id: 'm1',
          llmId: 'llm1',
          slug: 'claude-opus-4-7',
          displayName: 'Claude Opus 4.7',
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
    });

    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'test-key', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();

    // Zero-valued cache fields → undefined on the parsed ModelPricing (the
    // ?? fallback in CostCalculator handles it as base-rate billing).
    expect(snap.modelsBySlug).toEqual({
      'claude-opus-4-7': { inputPerMtok: 5, outputPerMtok: 25 },
    });
  });

  it('parses non-zero cache pricing fields and translates wire name cacheWrite → internal cacheCreation', async () => {
    mockFetch({
      '/v1/catalog/llms': [{ id: 'llm1', slug: 'anthropic', displayName: 'Anthropic', createdAt: 'x', updatedAt: 'x' }],
      '/v1/catalog/models?llm=anthropic': [
        {
          slug: 'claude-sonnet-4-6',
          isActive: true,
          currentPrice: {
            inputMicroCentsPerToken: '300',
            outputMicroCentsPerToken: '1500',
            cacheWriteMicroCentsPerToken: '375',
            cacheReadMicroCentsPerToken: '30',
          },
        },
      ],
    });

    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();

    expect(snap.modelsBySlug['claude-sonnet-4-6']).toEqual({
      inputPerMtok: 3,
      outputPerMtok: 15,
      cacheCreationPerMtok: 3.75,
      cacheReadPerMtok: 0.3,
    });
  });

  it('OpenAI-style row: cache-read present, cache-write zero → only cacheReadPerMtok set', async () => {
    mockFetch({
      '/v1/catalog/llms': [{ id: 'llm1', slug: 'openai', displayName: 'OpenAI', createdAt: 'x', updatedAt: 'x' }],
      '/v1/catalog/models?llm=openai': [
        {
          slug: 'gpt-5',
          isActive: true,
          currentPrice: {
            inputMicroCentsPerToken: '125',
            outputMicroCentsPerToken: '1000',
            cacheWriteMicroCentsPerToken: '0',
            cacheReadMicroCentsPerToken: '13',
          },
        },
      ],
    });

    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();

    expect(snap.modelsBySlug['gpt-5']).toEqual({
      inputPerMtok: 1.25,
      outputPerMtok: 10,
      cacheReadPerMtok: 0.13,
    });
    expect(snap.modelsBySlug['gpt-5'].cacheCreationPerMtok).toBeUndefined();
  });

  it('skips inactive models and models with no currentPrice', async () => {
    mockFetch({
      '/v1/catalog/llms': [{ id: 'llm1', slug: 'anthropic', displayName: 'Anthropic', createdAt: 'x', updatedAt: 'x' }],
      '/v1/catalog/models?llm=anthropic': [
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
          slug: 'claude-haiku-4-5',
          isActive: true,
          currentPrice: { inputMicroCentsPerToken: '100', outputMicroCentsPerToken: '500', cacheWriteMicroCentsPerToken: '0', cacheReadMicroCentsPerToken: '0' },
        },
      ],
    });

    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();

    expect(Object.keys(snap.modelsBySlug)).toEqual(['claude-haiku-4-5']);
    expect(snap.modelsBySlug['claude-haiku-4-5']).toEqual({ inputPerMtok: 1, outputPerMtok: 5 });
  });

  it('throws when token-svc returns non-2xx', async () => {
    globalThis.fetch = jest.fn(() => Promise.resolve(new Response('forbidden', { status: 403 })));
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', timeoutMs: 5000 });
    await expect(client.fetchCatalogSnapshot()).rejects.toThrow('returned 403');
  });
});
