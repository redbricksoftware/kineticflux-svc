import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';
import type { ModelCapabilityDTO } from '@kineticflux/shared-dto/tiers/index';
import { aggregateServableCapabilities, TierPublicViewService } from './tier-public-view.service.js';

const NONE: ModelCapabilityDTO = { maxContextTokens: 32_000, supportsToolCalling: false, supportsStructuredOutput: false, supportsStreaming: false, supportsVision: false };
const TOOLS: ModelCapabilityDTO = { ...NONE, maxContextTokens: 128_000, supportsToolCalling: true };
const VISION: ModelCapabilityDTO = { ...NONE, maxContextTokens: 64_000, supportsVision: true };
const anthropic = { provider: 'anthropic', modelSlug: 'super-secret-model-v9', capabilities: TOOLS };
const openai = { provider: 'openai', modelSlug: 'gpt5', capabilities: VISION };
const slaProfile = { targetLatencyP50Ms: 1000, targetLatencyP95Ms: 3000 };

describe('aggregateServableCapabilities', () => {
  it('has what at least one candidate can do, and the largest context', () => {
    expect(aggregateServableCapabilities([anthropic, openai])).toEqual({ ...NONE, maxContextTokens: 128_000, supportsToolCalling: true, supportsVision: true });
  });
  it('has nothing without candidates', () => {
    expect(aggregateServableCapabilities([])).toEqual({ ...NONE, maxContextTokens: 0 });
  });
});

describe('TierPublicViewService.listPublished', () => {
  const before = { ...process.env };
  beforeEach(() => {
    for (const name of Object.keys(process.env)) if (name.startsWith('KF_TIER_')) delete process.env[name];
  });
  afterEach(() => {
    process.env = { ...before };
  });

  const list = async (providerAllowlist: string[] = []) => {
    const routings = [{ tierKey: TierKeyENUM.FOCUS, version: '1.0', candidates: [anthropic, openai], slaProfile, publishedByUserId: 'somebody' }];
    return new TierPublicViewService({ listPublished: () => Promise.resolve(routings) } as never, { getForOrg: () => Promise.resolve({ providerAllowlist }) } as never).listPublished('org-1');
  };

  it('counts only the models that this installation has a key for', async () => {
    process.env.KF_TIER_OPENAI_KEY = 'k';
    expect((await list()).items).toEqual([{ tierKey: 'FOCUS', version: '1.0', usable: true, servableCapabilities: VISION, slaProfile }]);
  });

  it('says that a tier cannot be used without a key, or without a provider that the organization allows', async () => {
    expect((await list()).items).toMatchObject([{ usable: false }]);
    process.env.KF_TIER_ANTHROPIC_KEY = 'k';
    expect((await list()).items).toMatchObject([{ usable: true }]);
    expect((await list(['openai'])).items).toMatchObject([{ usable: false }]);
  });

  it('names no provider, model or person', async () => {
    const body = JSON.stringify(await list());
    for (const word of ['candidates', 'provider', 'modelSlug', 'anthropic', 'super-secret', 'somebody']) expect(body).not.toContain(word);
  });
});
