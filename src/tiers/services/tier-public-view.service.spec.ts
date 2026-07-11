import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { ModelCapabilityDTO, TierRoutingViewDTO } from '@kineticflux/shared-dto/tiers/index';
import { TierPublicViewService, aggregateServableCapabilities } from './tier-public-view.service.js';
import { candidateCapabilityKey } from './candidate-capabilities.util.js';

const CAP_TOOLS_ONLY: ModelCapabilityDTO = { maxContextTokens: 128_000, supportsToolCalling: true, supportsStructuredOutput: false, supportsStreaming: false, supportsVision: false };
const CAP_VISION_ONLY: ModelCapabilityDTO = { maxContextTokens: 64_000, supportsToolCalling: false, supportsStructuredOutput: false, supportsStreaming: false, supportsVision: true };
const CAP_NONE: ModelCapabilityDTO = { maxContextTokens: 32_000, supportsToolCalling: false, supportsStructuredOutput: false, supportsStreaming: false, supportsVision: false };

function tierView(overrides: Partial<TierRoutingViewDTO> = {}): TierRoutingViewDTO {
  return {
    tierKey: TierKeyENUM.FOCUS,
    version: '1.0',
    status: 'PUBLISHED',
    candidates: [
      { provider: 'anthropic', modelSlug: 'sonnet' },
      { provider: 'openai', modelSlug: 'gpt5' },
    ],
    capabilityFloor: { minContextTokens: 0, requiresToolCalling: false, requiresStructuredOutput: false, requiresStreaming: false, requiresVision: false },
    slaProfile: { targetLatencyP50Ms: 1000, targetLatencyP95Ms: 3000 },
    ...overrides,
  };
}

function capsMap(entries: Array<[string, string, ModelCapabilityDTO]>): Map<string, ModelCapabilityDTO> {
  return new Map(entries.map(([provider, modelSlug, cap]) => [candidateCapabilityKey(provider, modelSlug), cap]));
}

describe('aggregateServableCapabilities', () => {
  it('is true for a flag iff AT LEAST ONE candidate supports it (candidate A tools, B not -> supportsToolCalling true)', () => {
    const caps = capsMap([
      ['anthropic', 'sonnet', CAP_TOOLS_ONLY],
      ['openai', 'gpt5', CAP_NONE],
    ]);
    const result = aggregateServableCapabilities(tierView(), caps);
    expect(result.supportsToolCalling).toBe(true);
  });

  it('is false for a flag when ZERO candidates support it (neither supports vision -> supportsVision false)', () => {
    const caps = capsMap([
      ['anthropic', 'sonnet', CAP_TOOLS_ONLY],
      ['openai', 'gpt5', CAP_NONE],
    ]);
    const result = aggregateServableCapabilities(tierView(), caps);
    expect(result.supportsVision).toBe(false);
  });

  it('unions every flag independently across candidates', () => {
    const caps = capsMap([
      ['anthropic', 'sonnet', CAP_TOOLS_ONLY],
      ['openai', 'gpt5', CAP_VISION_ONLY],
    ]);
    const result = aggregateServableCapabilities(tierView(), caps);
    expect(result.supportsToolCalling).toBe(true);
    expect(result.supportsVision).toBe(true);
    expect(result.supportsStructuredOutput).toBe(false);
    expect(result.supportsStreaming).toBe(false);
  });

  it('maxContextTokens is the max across candidates', () => {
    const caps = capsMap([
      ['anthropic', 'sonnet', CAP_TOOLS_ONLY], // 128_000
      ['openai', 'gpt5', CAP_VISION_ONLY], // 64_000
    ]);
    const result = aggregateServableCapabilities(tierView(), caps);
    expect(result.maxContextTokens).toBe(128_000);
  });

  it('a candidate missing from the capability map contributes nothing to the aggregate', () => {
    const caps = capsMap([['anthropic', 'sonnet', CAP_TOOLS_ONLY]]); // openai/gpt5 absent
    const result = aggregateServableCapabilities(tierView(), caps);
    expect(result.supportsToolCalling).toBe(true);
    expect(result.maxContextTokens).toBe(128_000);
  });

  it('is all-false / zero context when no candidate resolves at all', () => {
    const result = aggregateServableCapabilities(tierView(), new Map());
    expect(result).toEqual({ maxContextTokens: 0, supportsToolCalling: false, supportsStructuredOutput: false, supportsStreaming: false, supportsVision: false });
  });
});

describe('TierPublicViewService.listPublished', () => {
  it('maps multiple published tiers, one servableCapabilities aggregate per tier', async () => {
    const focusView = tierView({ tierKey: TierKeyENUM.FOCUS, version: '1.0', candidates: [{ provider: 'anthropic', modelSlug: 'sonnet' }] });
    const deepView = tierView({ tierKey: TierKeyENUM.DEEP, version: '2.0', candidates: [{ provider: 'openai', modelSlug: 'gpt5' }] });

    const adminGet = jest.fn().mockResolvedValue({ items: [focusView, deepView], nextCursor: null });
    const resolveModelCapabilities = jest.fn().mockImplementation((provider: string) => Promise.resolve(provider === 'anthropic' ? CAP_TOOLS_ONLY : CAP_VISION_ONLY));
    const service = new TierPublicViewService({ adminGet, resolveModelCapabilities } as never);

    const result = await service.listPublished();

    expect(result.nextCursor).toBeNull();
    expect(result.items).toHaveLength(2);

    const focus = result.items.find((i) => i.tierKey === TierKeyENUM.FOCUS);
    const deep = result.items.find((i) => i.tierKey === TierKeyENUM.DEEP);
    expect(focus).toEqual({ tierKey: TierKeyENUM.FOCUS, version: '1.0', servableCapabilities: CAP_TOOLS_ONLY, slaProfile: focusView.slaProfile });
    expect(deep).toEqual({ tierKey: TierKeyENUM.DEEP, version: '2.0', servableCapabilities: CAP_VISION_ONLY, slaProfile: deepView.slaProfile });

    expect(adminGet).toHaveBeenCalledWith('/v1/admin/tier-routing/published');
    expect(resolveModelCapabilities).toHaveBeenCalledTimes(2);
  });

  it('never leaks candidates/provider/modelSlug in the serialized response', async () => {
    const view = tierView({ candidates: [{ provider: 'anthropic', modelSlug: 'super-secret-model-v9' }] });
    const adminGet = jest.fn().mockResolvedValue({ items: [view], nextCursor: null });
    const resolveModelCapabilities = jest.fn().mockResolvedValue(CAP_TOOLS_ONLY);
    const service = new TierPublicViewService({ adminGet, resolveModelCapabilities } as never);

    const result = await service.listPublished();
    const serialized = JSON.stringify(result);

    expect(serialized).not.toMatch(/candidates/i);
    expect(serialized).not.toMatch(/provider/i);
    expect(serialized).not.toMatch(/modelSlug/i);
    expect(serialized).not.toContain('anthropic');
    expect(serialized).not.toContain('super-secret-model-v9');
    expect(Object.keys(result.items[0])).toEqual(['tierKey', 'version', 'servableCapabilities', 'slaProfile']);
  });

  it('returns an empty list without any capability fetches when there are no published tiers', async () => {
    const adminGet = jest.fn().mockResolvedValue({ items: [], nextCursor: null });
    const resolveModelCapabilities = jest.fn();
    const service = new TierPublicViewService({ adminGet, resolveModelCapabilities } as never);

    const result = await service.listPublished();

    expect(result).toEqual({ items: [], nextCursor: null });
    expect(resolveModelCapabilities).not.toHaveBeenCalled();
  });
});
