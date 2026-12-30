import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { TierResolutionService } from './tier-resolution.service.js';
import { TierCapabilityMissError, TierNotPublishedError } from '../errors/tierResolution.errors.js';

const capFull = { maxContextTokens: 200000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: true };
const capNoTools = { ...capFull, supportsToolCalling: false };
const capNoVision = { ...capFull, supportsVision: false };
const capNoStructured = { ...capFull, supportsStructuredOutput: false };
const capSmallContext = { ...capFull, maxContextTokens: 500 };

type Cap = typeof capFull;
const candidate = (provider: string, capabilities: Cap) => ({ provider, modelSlug: provider === 'openai' ? 'gpt5' : 'sonnet', config: {}, capabilities });

function build(candidates = [candidate('anthropic', capFull), candidate('openai', capNoTools)], published = true) {
  const tiers = { findPublished: jest.fn().mockResolvedValue(published ? { tierKey: 'FOCUS', version: '1.0', candidates } : null) };
  const orgConfig = { getForOrg: jest.fn().mockResolvedValue({ providerAllowlist: [], modelDisclosure: false }) };
  const creds = { resolveFor: jest.fn().mockReturnValue({ kind: 'api_key', apiKey: 'k', baseUrl: null }) };
  return new TierResolutionService(tiers as never, orgConfig as never, creds as never);
}

describe('resolveTier', () => {
  const base = { tierKey: 'FOCUS' as never, orgId: 'org1', needs: { tools: false, vision: false, structuredOutput: false, estimatedPromptTokens: 1000 } };

  it('returns ordered candidates each stamped with capabilities + JIT credential', async () => {
    const res = await build().resolveTier(base);
    expect(res.tierVersion).toBe('1.0');
    expect(res.candidates.map((c) => c.provider)).toEqual(['anthropic', 'openai']);
    expect(res.candidates[0].credential).toEqual({ kind: 'api_key', apiKey: 'k', baseUrl: null });
  });

  it('drops a candidate that cannot meet the request need (tools) — a tools request never lands on a no-tools model', async () => {
    const res = await build().resolveTier({ ...base, needs: { ...base.needs, tools: true } });
    expect(res.candidates.map((c) => c.provider)).toEqual(['anthropic']); // openai (no tools) filtered out
  });

  it('leaves out a candidate when its credential cannot be had, and fails with that only when no other is left (svc-110-04)', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const unusable = new Set(['openai']);
    const down = (provider: string) => {
      if (unusable.has(provider)) throw new ServiceUnavailableException(`${provider} is not configured`);
    };
    const svc = build();
    (svc as unknown as { creds: { resolveFor: jest.Mock } }).creds.resolveFor.mockImplementation((p: string) => (down(p), { kind: 'api_key', apiKey: 'k', baseUrl: null }));

    expect((await svc.resolveTier(base)).candidates.map((c) => c.provider)).toEqual(['anthropic']);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('openai/gpt5'));
    unusable.add('anthropic');
    await expect(svc.resolveTier(base)).rejects.toBeInstanceOf(ServiceUnavailableException);
    error.mockRestore();
  });

  it('hard-fails when NO candidate can serve the need', async () => {
    const svc = build([candidate('anthropic', capNoTools), candidate('openai', capNoTools)]);
    await expect(svc.resolveTier({ ...base, needs: { ...base.needs, tools: true } })).rejects.toThrow(TierCapabilityMissError);
  });

  it('respects the tenant allowlist and hard-fails if it starves the set', async () => {
    const svc = build();
    (svc as unknown as { orgConfig: { getForOrg: jest.Mock } }).orgConfig.getForOrg.mockResolvedValue({ providerAllowlist: ['deepseek'], modelDisclosure: false });
    await expect(svc.resolveTier(base)).rejects.toThrow(TierCapabilityMissError);
  });

  it('mentions the allowlist in the hard-fail message when no needs are the culprit', async () => {
    const svc = build();
    (svc as unknown as { orgConfig: { getForOrg: jest.Mock } }).orgConfig.getForOrg.mockResolvedValue({ providerAllowlist: ['deepseek'], modelDisclosure: false });
    await expect(svc.resolveTier(base)).rejects.toThrow(/allowlist/i);
  });

  it('throws TierNotPublishedError when the tier has no published version', async () => {
    const svc = build([], false);
    await expect(svc.resolveTier(base)).rejects.toThrow(TierNotPublishedError);
  });

  it('drops a candidate that cannot meet the vision need', async () => {
    const svc = build([candidate('anthropic', capFull), candidate('openai', capNoVision)]);
    const res = await svc.resolveTier({ ...base, needs: { ...base.needs, vision: true } });
    expect(res.candidates.map((c) => c.provider)).toEqual(['anthropic']);
  });

  it('drops a candidate that cannot meet the structuredOutput need', async () => {
    const svc = build([candidate('anthropic', capFull), candidate('openai', capNoStructured)]);
    const res = await svc.resolveTier({ ...base, needs: { ...base.needs, structuredOutput: true } });
    expect(res.candidates.map((c) => c.provider)).toEqual(['anthropic']);
  });

  it('drops a candidate whose context window cannot fit the estimated prompt', async () => {
    const svc = build([candidate('anthropic', capFull), candidate('openai', capSmallContext)]);
    const res = await svc.resolveTier({ ...base, needs: { ...base.needs, estimatedPromptTokens: 1000 } });
    expect(res.candidates.map((c) => c.provider)).toEqual(['anthropic']);
  });

  it('takes the pinned version, and the latest one for "latest"', async () => {
    const svc = build();
    const { findPublished } = (svc as unknown as { tiers: { findPublished: jest.Mock } }).tiers;
    for (const versionPin of ['2.0', 'latest', undefined]) await svc.resolveTier({ ...base, versionPin });
    expect(findPublished.mock.calls).toEqual([
      ['FOCUS', '2.0'],
      ['FOCUS', undefined],
      ['FOCUS', undefined],
    ]);
  });

  it('keeps the order of the tier (primary first)', async () => {
    const res = await build([candidate('openai', capFull), candidate('anthropic', capFull)]).resolveTier(base);
    expect(res.candidates.map((c) => c.provider)).toEqual(['openai', 'anthropic']);
  });
});
