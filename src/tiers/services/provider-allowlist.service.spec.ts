import { filterCandidates } from '../tierAvailability.js';
import { ProviderAllowlistService } from './provider-allowlist.service.js';

const capabilities = { maxContextTokens: 1000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: true };
const tier = (tierKey: string, version: string, ...providers: string[]) => ({ tierKey, version, candidates: providers.map((provider) => ({ provider, modelSlug: 'm', capabilities })) });
/** The latest version of a tier comes first, as in the service. */
const service = (...published: ReturnType<typeof tier>[]) => new ProviderAllowlistService({ listPublished: () => Promise.resolve(published) } as never);
const REFUSED = { status: 400, response: { code: 'TIER_WITHOUT_PROVIDER' } };

describe('filterCandidates', () => {
  it('takes every provider when the list is empty, and those of the list otherwise', () => {
    const { candidates } = tier('FOCUS', '1', 'anthropic', 'openai');
    expect(filterCandidates(candidates, [])).toHaveLength(2);
    expect(filterCandidates(candidates, ['anthropic']).map((c) => c.provider)).toEqual(['anthropic']);
  });
});

describe('ProviderAllowlistService', () => {
  const before = { ...process.env };
  beforeEach(() => Object.assign(process.env, { KF_TIER_ANTHROPIC_KEY: 'a', KF_TIER_OPENAI_KEY: 'o' }));
  afterEach(() => {
    process.env = { ...before };
  });

  it('refuses a change that leaves a tier without a provider, and names the tier', async () => {
    const svc = service(tier('SWIFT', '1.0', 'anthropic'), tier('FOCUS', '2.0', 'anthropic', 'openai'));
    await expect(svc.assertChangeKeepsCoverage([], ['openai'])).rejects.toMatchObject(REFUSED);
    await expect(svc.assertChangeKeepsCoverage([], ['openai'])).rejects.toThrow('SWIFT 1.0');
  });

  it('one provider that is left is enough', async () => {
    await expect(service(tier('FOCUS', '1.0', 'anthropic', 'openai')).assertChangeKeepsCoverage([], ['openai'])).resolves.toBeUndefined();
  });

  it('counts only a provider that this installation has a key for', async () => {
    delete process.env.KF_TIER_OPENAI_KEY;
    await expect(service(tier('FOCUS', '1.0', 'anthropic', 'openai')).assertChangeKeepsCoverage([], ['openai'])).rejects.toMatchObject(REFUSED);
  });

  it('a tier that could not be used before keeps nobody from a change (SVC-BUG-131)', async () => {
    await expect(service(tier('FOCUS', '1.0', 'anthropic')).assertChangeKeepsCoverage(['openai'], ['openai', 'aws-bedrock'])).resolves.toBeUndefined();
  });

  it('looks at the latest version of a tier only: an older one cannot be taken back', async () => {
    await expect(service(tier('FOCUS', '2.0', 'openai'), tier('FOCUS', '1.0', 'anthropic')).assertChangeKeepsCoverage([], ['openai'])).resolves.toBeUndefined();
  });
});
