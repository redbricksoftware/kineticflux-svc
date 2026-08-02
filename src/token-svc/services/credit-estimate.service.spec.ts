import { jest } from '@jest/globals';
import { CreditEstimateService } from './credit-estimate.service.js';
import type { TokenSvcClientService } from './token-svc-client.service.js';
import { platformCreditsMicroForCostCents } from '../creditEstimate.js';

const PRICE = {
  id: 'p-1',
  modelId: 'm-1',
  // 300 µ¢/token in, 1500 µ¢/token out, 100/10 for cache write/read.
  inputMicroCentsPerToken: '300',
  outputMicroCentsPerToken: '1500',
  cacheWriteMicroCentsPerToken: '100',
  cacheReadMicroCentsPerToken: '10',
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: null,
};

const MODEL = { id: 'm-1', llmId: 'l-1', slug: 'claude-opus-4-7', displayName: 'Opus', isActive: true, retiredAt: null, currentPrice: PRICE, llm: null };

/** 1 credit = 1¢ — the identity peg, so credits and cents line up 1:1. */
const UNIT_PEG = '1000000';

function build(over: { models?: unknown; peg?: unknown; modelsThrows?: boolean; pegThrows?: boolean } = {}) {
  const adminGet = jest.fn(async () => {
    if (over.modelsThrows) throw new Error('token-svc down');
    return over.models ?? { items: [MODEL] };
  });
  const getCreditPeg = jest.fn(async () => {
    if (over.pegThrows) throw new Error('token-svc down');
    return over.peg ?? { creditValueMicroCents: UNIT_PEG };
  });
  const client = { adminGet, getCreditPeg } as unknown as TokenSvcClientService;
  return { svc: new CreditEstimateService(client), adminGet, getCreditPeg };
}

const req = (estimate: Record<string, string>) => ({ llm: 'anthropic', model: 'claude-opus-4-7', estimate }) as never;

describe('CreditEstimateService', () => {
  it('prices a call from the catalog price and the peg', async () => {
    const { svc } = build();
    // 1000·300 + 100·1500 = 450_000 µ¢ → at the unit peg, 450_000 µcredits.
    await expect(svc.estimate(req({ inputTokens: '1000', outputTokens: '100' }))).resolves.toEqual({ modelKnown: true, estimatedCreditsMicro: '450000' });
  });

  it('includes the cache counters and treats absent ones as zero', async () => {
    const { svc } = build();
    const withCache = await svc.estimate(req({ inputTokens: '0', outputTokens: '0', cacheWriteTokens: '10', cacheReadTokens: '20' }));
    // 10·100 + 20·10 = 1200 µ¢.
    expect(withCache.estimatedCreditsMicro).toBe('1200');
    const without = await svc.estimate(req({ inputTokens: '0', outputTokens: '0' }));
    expect(without.estimatedCreditsMicro).toBe('0');
  });

  it('re-denominates against a non-unit peg', async () => {
    // 2¢ per credit → half as many credits for the same spend.
    const { svc } = build({ peg: { creditValueMicroCents: '2000000' } });
    await expect(svc.estimate(req({ inputTokens: '1000', outputTokens: '100' }))).resolves.toEqual({ modelKnown: true, estimatedCreditsMicro: '225000' });
  });

  /**
   * The estimate a user reads and the hold svc takes must be the same number,
   * or the widget quietly lies about what a run will cost. This pins them to
   * the one formula rather than trusting two call sites to agree.
   */
  it('agrees exactly with the credit-hold path for the same spend', async () => {
    const { svc } = build({ peg: { creditValueMicroCents: '2000000' } });
    // 1_000_000 tokens at 300 µ¢ = 300_000_000 µ¢ = 300 whole cents.
    const res = await svc.estimate(req({ inputTokens: '1000000', outputTokens: '0' }));
    expect(res.estimatedCreditsMicro).toBe(platformCreditsMicroForCostCents(300n, 2000000n).toString());
  });

  describe('refuses to invent a number it cannot stand behind', () => {
    it('reports modelKnown:false for a slug missing from the catalog', async () => {
      const { svc, getCreditPeg } = build({ models: { items: [] } });
      await expect(svc.estimate(req({ inputTokens: '1000', outputTokens: '100' }))).resolves.toEqual({ modelKnown: false, estimatedCreditsMicro: null });
      // Short-circuits before the peg round-trip.
      expect(getCreditPeg).not.toHaveBeenCalled();
    });

    it('reports modelKnown:false for a catalogued model with no current price', async () => {
      const { svc } = build({ models: { items: [{ ...MODEL, currentPrice: null }] } });
      await expect(svc.estimate(req({ inputTokens: '1000', outputTokens: '100' }))).resolves.toEqual({ modelKnown: false, estimatedCreditsMicro: null });
    });

    it.each([
      ['a zero peg', { creditValueMicroCents: '0' }],
      ['a non-numeric peg', { creditValueMicroCents: 'nope' }],
    ])('returns a null estimate on %s — never a confident 0 credits', async (_label, peg) => {
      const { svc } = build({ peg });
      // modelKnown stays TRUE: the model priced fine, our pricing data did not.
      await expect(svc.estimate(req({ inputTokens: '1000', outputTokens: '100' }))).resolves.toEqual({ modelKnown: true, estimatedCreditsMicro: null });
    });

    it.each([
      ['the catalog lookup fails', { modelsThrows: true }, { modelKnown: false, estimatedCreditsMicro: null }],
      ['the peg fetch fails', { pegThrows: true }, { modelKnown: true, estimatedCreditsMicro: null }],
    ])('fails soft when %s — a degraded token-svc must not 500 a display widget', async (_label, over, expected) => {
      const { svc } = build(over);
      await expect(svc.estimate(req({ inputTokens: '1000', outputTokens: '100' }))).resolves.toEqual(expected);
    });
  });

  /**
   * Negative control for the null cases above: they must be reachable ONLY on
   * the degraded paths. A build with everything healthy returns a real figure,
   * so "null" above is a real observation rather than the service being unable
   * to price anything at all.
   */
  it('a fully healthy build DOES produce a non-null estimate', async () => {
    const { svc } = build();
    const res = await svc.estimate(req({ inputTokens: '1', outputTokens: '0' }));
    expect(res.estimatedCreditsMicro).not.toBeNull();
    expect(BigInt(res.estimatedCreditsMicro!)).toBeGreaterThan(0n);
  });

  it('filters the catalog by the requested vendor rather than fetching everything', async () => {
    const { svc, adminGet } = build();
    await svc.estimate(req({ inputTokens: '1', outputTokens: '1' }));
    expect(adminGet).toHaveBeenCalledWith('/v1/catalog/models', { llm: 'anthropic' });
  });
});
