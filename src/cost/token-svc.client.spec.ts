import { TokenSvcClient } from './token-svc.client';

describe('TokenSvcClient.fetchCatalogSnapshot', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockFetch(responses: Record<string, unknown>) {
    globalThis.fetch = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      for (const [suffix, body] of Object.entries(responses)) {
        if (url.endsWith(suffix)) {
          return new Response(JSON.stringify(body), { status: 200 });
        }
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;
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

    expect(snap.modelsBySlug).toEqual({
      'claude-opus-4-7': { inputPerMtok: 5, outputPerMtok: 25 },
    });
  });

  it('skips inactive models and models with no currentPrice', async () => {
    mockFetch({
      '/v1/catalog/llms': [{ id: 'llm1', slug: 'anthropic', displayName: 'Anthropic', createdAt: 'x', updatedAt: 'x' }],
      '/v1/catalog/models?llm=anthropic': [
        {
          slug: 'retired-model',
          isActive: false,
          currentPrice: { inputMicroCentsPerToken: '999', outputMicroCentsPerToken: '999' },
        },
        {
          slug: 'unpriced-model',
          isActive: true,
          currentPrice: null,
        },
        {
          slug: 'claude-haiku-4-5',
          isActive: true,
          currentPrice: { inputMicroCentsPerToken: '100', outputMicroCentsPerToken: '500' },
        },
      ],
    });

    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();

    expect(Object.keys(snap.modelsBySlug)).toEqual(['claude-haiku-4-5']);
    expect(snap.modelsBySlug['claude-haiku-4-5']).toEqual({ inputPerMtok: 1, outputPerMtok: 5 });
  });

  it('throws when token-svc returns non-2xx', async () => {
    globalThis.fetch = jest.fn(async () => new Response('forbidden', { status: 403 })) as unknown as typeof fetch;
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', timeoutMs: 5000 });
    await expect(client.fetchCatalogSnapshot()).rejects.toThrow('returned 403');
  });
});
