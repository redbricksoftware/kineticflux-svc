import { BadRequestException } from '@nestjs/common';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import { ProviderFactory } from './provider.factory.js';
import { AnthropicProvider } from './anthropic.provider.js';
import type { LlmProvider, LlmCredential } from './types.js';

const apiKeyCred = (baseUrl: string | null = null): LlmCredential => ({ kind: 'api_key', apiKey: 'k', baseUrl });

describe('ProviderFactory', () => {
  it('builds an AnthropicProvider for ANTHROPIC', async () => {
    const f = new ProviderFactory();
    const p = await f.forResolvedConfig({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred() });
    expect(p).toBeInstanceOf(AnthropicProvider);
  });

  it('builds an AnthropicProvider for OLLAMA (localhost baseUrl allowed in dev)', async () => {
    const f = new ProviderFactory();
    const p = await f.forResolvedConfig({ provider: AssistProviderENUM.OLLAMA, credential: apiKeyCred('http://localhost:11434') });
    expect(p).toBeInstanceOf(AnthropicProvider);
  });

  it('throws BadRequestException for a not-yet-supported provider', async () => {
    const f = new ProviderFactory();
    await expect(f.forResolvedConfig({ provider: 'OPENAI' as AssistProviderENUM, credential: apiKeyCred() })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('returns the injected test override when set', async () => {
    const f = new ProviderFactory();
    const fake = {} as LlmProvider;
    f.setOverrideForTest(fake);
    const p = await f.forResolvedConfig({ provider: AssistProviderENUM.ANTHROPIC, credential: apiKeyCred() });
    expect(p).toBe(fake);
  });
});
