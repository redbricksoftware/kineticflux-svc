import { TierKeyENUM } from '@kineticflux/shared-dto/enums/tierKey.enum';

const PROVIDER_KEY = 'KF_TIER_ANTHROPIC_KEY';
const capabilities = { maxContextTokens: 200_000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: true };

/** For the EntityManager of a spec that starts runs: the FOCUS tier is published. With `withTierKey` a run can use it. */
export const usableTier = {
  find: () => Promise.resolve([{ tierKey: TierKeyENUM.FOCUS, version: '1.0', status: 'PUBLISHED', candidates: [{ provider: 'anthropic', modelSlug: 'm', capabilities }] }]),
  findOne: () => Promise.resolve(null),
};

/** This installation has a key for the tier, in every test of the file. */
export function withTierKey(): void {
  const before = process.env[PROVIDER_KEY];
  beforeAll(() => {
    process.env[PROVIDER_KEY] = 'k';
  });
  afterAll(() => {
    if (before === undefined) delete process.env[PROVIDER_KEY];
    else process.env[PROVIDER_KEY] = before;
  });
}
