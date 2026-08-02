import { filterCandidates, wouldStarveTier } from './provider-allowlist.service.js';

const focus = {
  candidates: [
    { provider: 'anthropic', modelSlug: 'x' },
    { provider: 'openai', modelSlug: 'y' },
  ],
};

describe('provider allowlist', () => {
  it('empty allowlist means all providers eligible', () => {
    expect(filterCandidates(focus.candidates, [])).toHaveLength(2);
  });
  it('intersects candidates with the enabled provider set', () => {
    expect(filterCandidates(focus.candidates, ['anthropic']).map((c) => c.provider)).toEqual(['anthropic']);
  });
  it('wouldStarveTier is true when a change drops a tier below 2 serviceable providers', () => {
    expect(wouldStarveTier(focus.candidates, ['anthropic'])).toBe(true); // only 1 left
    expect(wouldStarveTier(focus.candidates, ['anthropic', 'openai'])).toBe(false);
    expect(wouldStarveTier(focus.candidates, [])).toBe(false); // empty = all = 2
  });

  // SVC-BUG-131
  describe('wouldStarveTier — baseline-coverage guard (SVC-BUG-131)', () => {
    /** A published tier with 2 CANDIDATES but only 1 distinct provider — the
     * exact "opus primary + haiku backup" cost-fallback shape token-svc's
     * publish gate (>=2 candidates, not >=2 providers) allows through. */
    const sameProviderTier = {
      candidates: [
        { provider: 'anthropic', modelSlug: 'opus' },
        { provider: 'anthropic', modelSlug: 'haiku' },
      ],
    };

    it('never flags a tier whose own baseline already has <2 distinct providers, for ANY allowlist', () => {
      expect(wouldStarveTier(sameProviderTier.candidates, [])).toBe(false); // permissive
      expect(wouldStarveTier(sameProviderTier.candidates, ['anthropic'])).toBe(false); // strict tightening, no-op on this tier
      expect(wouldStarveTier(sameProviderTier.candidates, ['openai'])).toBe(false); // would zero out this tier's candidates entirely — still not a "starvation this change caused"
    });

    it('still flags a genuinely multi-provider tier (baseline >=2) that a change would drop below 2', () => {
      expect(wouldStarveTier(focus.candidates, ['anthropic'])).toBe(true);
    });

    it('a single-candidate tier (trivially <2 baseline) is also never flagged', () => {
      const singleCandidateTier = [{ provider: 'anthropic', modelSlug: 'opus' }];
      expect(wouldStarveTier(singleCandidateTier, [])).toBe(false);
      expect(wouldStarveTier(singleCandidateTier, ['openai'])).toBe(false);
    });
  });
});
