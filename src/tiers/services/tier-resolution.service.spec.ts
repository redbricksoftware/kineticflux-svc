import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { TierResolutionService } from './tier-resolution.service.js';
import { TierCapabilityMissError, TierNotPublishedError } from '../errors/tierResolution.errors.js';

const capFull = { maxContextTokens: 200000, supportsToolCalling: true, supportsStructuredOutput: true, supportsStreaming: true, supportsVision: true };
const capNoTools = { ...capFull, supportsToolCalling: false };
const capNoVision = { ...capFull, supportsVision: false };
const capNoStructured = { ...capFull, supportsStructuredOutput: false };
const capSmallContext = { ...capFull, maxContextTokens: 500 };

function build(over: Partial<Record<string, unknown>> = {}) {
  const tokenSvc = {
    resolveTierRouting: jest.fn().mockResolvedValue({
      tierKey: 'FOCUS',
      version: '1.0',
      candidates: [
        { provider: 'anthropic', modelSlug: 'sonnet', config: {} },
        { provider: 'openai', modelSlug: 'gpt5', config: {} },
      ],
    }),
    resolveModelCapabilities: jest.fn().mockImplementation((p: string) => (p === 'openai' ? capNoTools : capFull)),
    ...((over.tokenSvc as object) ?? {}),
  };
  const orgConfig = { getForOrg: jest.fn().mockResolvedValue({ providerAllowlist: [], modelDisclosure: false }) };
  const creds = { resolveFor: jest.fn().mockReturnValue({ kind: 'api_key', apiKey: 'k', baseUrl: null }) };
  return new TierResolutionService(tokenSvc as never, orgConfig as never, creds as never);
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

  it.each(['its credential', 'its capabilities'])('leaves out a candidate when %s cannot be had, and fails with that only when no other is left (svc-110-04)', async (what) => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const unusable = new Set(['openai']);
    const down = (provider: string) => {
      if (unusable.has(provider)) throw new ServiceUnavailableException(`${provider} is not configured`);
    };
    const svc = build(what === 'its capabilities' ? { tokenSvc: { resolveModelCapabilities: jest.fn((p: string) => Promise.resolve().then(() => (down(p), capFull))) } } : {});
    if (what === 'its credential') (svc as unknown as { creds: { resolveFor: jest.Mock } }).creds.resolveFor.mockImplementation((p: string) => (down(p), { kind: 'api_key', apiKey: 'k', baseUrl: null }));

    expect((await svc.resolveTier(base)).candidates.map((c) => c.provider)).toEqual(['anthropic']);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('openai/gpt5'));
    unusable.add('anthropic');
    await expect(svc.resolveTier(base)).rejects.toBeInstanceOf(ServiceUnavailableException);
    error.mockRestore();
  });

  it('hard-fails when NO candidate can serve the need', async () => {
    const svc = build({ tokenSvc: { resolveModelCapabilities: jest.fn().mockResolvedValue(capNoTools) } });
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
    const svc = build({ tokenSvc: { resolveTierRouting: jest.fn().mockResolvedValue(null) } });
    await expect(svc.resolveTier(base)).rejects.toThrow(TierNotPublishedError);
  });

  it('drops a candidate that cannot meet the vision need', async () => {
    const svc = build({ tokenSvc: { resolveModelCapabilities: jest.fn().mockImplementation((p: string) => (p === 'openai' ? capNoVision : capFull)) } });
    const res = await svc.resolveTier({ ...base, needs: { ...base.needs, vision: true } });
    expect(res.candidates.map((c) => c.provider)).toEqual(['anthropic']);
  });

  it('drops a candidate that cannot meet the structuredOutput need', async () => {
    const svc = build({ tokenSvc: { resolveModelCapabilities: jest.fn().mockImplementation((p: string) => (p === 'openai' ? capNoStructured : capFull)) } });
    const res = await svc.resolveTier({ ...base, needs: { ...base.needs, structuredOutput: true } });
    expect(res.candidates.map((c) => c.provider)).toEqual(['anthropic']);
  });

  it('drops a candidate whose context window cannot fit the estimated prompt', async () => {
    const svc = build({ tokenSvc: { resolveModelCapabilities: jest.fn().mockImplementation((p: string) => (p === 'openai' ? capSmallContext : capFull)) } });
    const res = await svc.resolveTier({ ...base, needs: { ...base.needs, estimatedPromptTokens: 1000 } });
    expect(res.candidates.map((c) => c.provider)).toEqual(['anthropic']);
  });

  it('passes versionPin through to the token-svc routing lookup', async () => {
    const svc = build();
    await svc.resolveTier({ ...base, versionPin: '2.0' });
    expect((svc as unknown as { tokenSvc: { resolveTierRouting: jest.Mock } }).tokenSvc.resolveTierRouting).toHaveBeenCalledWith('FOCUS', '2.0');
  });

  it('preserves candidate order from the routing view (primary first) when both survive the gate', async () => {
    const svc = build({
      tokenSvc: {
        resolveTierRouting: jest.fn().mockResolvedValue({
          tierKey: 'FOCUS',
          version: '1.0',
          candidates: [
            { provider: 'openai', modelSlug: 'gpt5', config: {} },
            { provider: 'anthropic', modelSlug: 'sonnet', config: {} },
          ],
        }),
        resolveModelCapabilities: jest.fn().mockResolvedValue(capFull),
      },
    });
    const res = await svc.resolveTier(base);
    expect(res.candidates.map((c) => c.provider)).toEqual(['openai', 'anthropic']);
  });
});
