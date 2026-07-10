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
});
