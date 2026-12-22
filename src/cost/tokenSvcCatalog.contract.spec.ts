/**
 * Wire-contract guard for the token-svc → svc catalog GET responses
 * (`/v1/catalog/llms`, `/v1/catalog/models`) that `TokenSvcClient.fetchCatalogSnapshot`
 * parses to build the pricing cache.
 *
 * Unlike the svc → token-svc usage-POST contract specs (e.g.
 * `assistUsageBody.contract.spec.ts`), this is a RECEIVING contract: svc has no
 * local class-validator DTO to validate against, because token-svc is a
 * separate repo/package and the response shape is plain JSON, not a
 * shared-dto type. The next best thing is pinning a fixture built from
 * token-svc's REAL producer functions — `serializeLlm` / `serializeModelWithPrice`
 * / `serializeModelPrice` (token-svc src/catalog/serialize.ts) as returned by
 * `PublicCatalogController.llms`/`.models` (src/catalog/controllers/public-catalog.controller.ts)
 * — with every field those functions emit, not just the subset the client
 * reads. A hand-trimmed fixture could stay green even if token-svc renamed or
 * dropped an envelope field the client secretly depended on; this one can't.
 *
 * Verified live against token-svc `14c872074508b693f2c1caf88162c376c25cce9b`
 * (2026-08-03) — CatalogService.listLlms/listModelsByLlmSlug both return
 * `{items, nextCursor}`, and the controllers pass that through unwrapped
 * (`return { items: items.map(serialize...), nextCursor }`). If token-svc ever
 * stops wrapping in an envelope, or renames `items`/`nextCursor`, this fixture
 * (copied from the real serializer output shape) will still look like what the
 * client expects — so also re-verify against the live source before trusting a
 * green run here after a token-svc catalog change.
 */
import { TokenSvcClient } from './token-svc.client.js';

describe('svc ⟵ token-svc catalog envelope contract', () => {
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

  // Full shape of `serializeLlm(llm)` — token-svc src/catalog/serialize.ts.
  const LLM_FULL = { id: 'llm-anthropic', slug: 'anthropic', displayName: 'Anthropic' };

  // Full shape of `serializeModelWithPrice(model)`, including every field the
  // real serializer emits (capability flags, retiredAt, the nested `llm`
  // object) — not just inputMicroCentsPerToken/outputMicroCentsPerToken/
  // cacheWrite/cacheRead that TokenSvcClient actually reads. Proves the parse
  // survives the REAL producer's full row, not a pre-trimmed one.
  const MODEL_FULL = {
    id: 'model-sonnet-4-6',
    llmId: 'llm-anthropic',
    slug: 'claude-sonnet-5-6',
    displayName: 'Claude Sonnet 5.6',
    isActive: true,
    retiredAt: null,
    maxContextTokens: 200000,
    supportsToolCalling: true,
    supportsStructuredOutput: true,
    supportsStreaming: true,
    supportsVision: true,
    currentPrice: {
      id: 'price-1',
      modelId: 'model-sonnet-4-6',
      inputMicroCentsPerToken: '300',
      outputMicroCentsPerToken: '1500',
      cacheWriteMicroCentsPerToken: '375',
      cacheReadMicroCentsPerToken: '30',
      audioSecondMicroCents: '0',
      charMicroCents: '0',
      effectiveFrom: '2026-08-01T00:00:00.000Z',
      effectiveTo: null,
    },
    llm: LLM_FULL,
  };

  it('parses the real {items, nextCursor} envelope shape token-svc returns from both catalog routes', async () => {
    mockFetch({
      '/v1/catalog/llms': { items: [LLM_FULL], nextCursor: null },
      '/v1/catalog/models?llm=anthropic': { items: [MODEL_FULL], nextCursor: null },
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

  // Negative control: the SAME full-shaped row without the envelope wrapper
  // (a bare array, the pre-fix out-of-spec shape token-svc has never actually
  // returned) must NOT parse — proves the pass above is really exercising the
  // {items} unwrap, not tolerating whatever shape shows up.
  it('a bare array of the same real-shaped row (no envelope) is rejected, not silently accepted', async () => {
    mockFetch({
      '/v1/catalog/llms': [LLM_FULL],
      '/v1/catalog/models?llm=anthropic': [MODEL_FULL],
    });
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', adminKey: '', timeoutMs: 5000 });
    await expect(client.fetchCatalogSnapshot()).rejects.toThrow();
  });

  // nextCursor is always null today (svc discards it — every list is small
  // enough to fetch in one page), but a non-null value must not break parsing
  // if token-svc ever starts paginating the catalog.
  it('tolerates a non-null nextCursor without breaking the parse (svc does not paginate the catalog today)', async () => {
    mockFetch({
      '/v1/catalog/llms': { items: [LLM_FULL], nextCursor: 'cursor-abc' },
      '/v1/catalog/models?llm=anthropic': { items: [MODEL_FULL], nextCursor: null },
    });
    const client = new TokenSvcClient({ baseUrl: 'http://token-svc:3001', orgKey: 'k', adminKey: '', timeoutMs: 5000 });
    const snap = await client.fetchCatalogSnapshot();
    expect(Object.keys(snap.modelsBySlug)).toEqual(['claude-sonnet-5-6']);
  });
});
