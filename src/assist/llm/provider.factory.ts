import { BadRequestException, Injectable } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { AssistProviderENUM } from '@kineticflux/shared-dto';
import type { LlmProvider, LlmCredential } from './types.js';
import { AnthropicProvider } from './anthropic.provider.js';
import { OpenAiProvider } from './openai.provider.js';
import { assertAssistBaseUrlAllowed } from '../../shared/network/assertAssistBaseUrl.js';

export interface ResolvedProviderConfig {
  provider: AssistProviderENUM;
  credential: LlmCredential;
}

/**
 * Build an `api_key` credential (Anthropic / OpenAI / Ollama) from a resolved
 * key + optional baseUrl. Consumers derive the LlmCredential at the call boundary
 * (Phase 1/2); Phase 3 moves credential construction into the resolver once AWS
 * (Bedrock) credentials exist.
 */
export function apiKeyCredential(apiKey: string, baseUrl: string | null): Extract<LlmCredential, { kind: 'api_key' }> {
  return { kind: 'api_key', apiKey, baseUrl };
}

function requireApiKey(cfg: ResolvedProviderConfig): Extract<LlmCredential, { kind: 'api_key' }> {
  if (cfg.credential.kind !== 'api_key') {
    throw new BadRequestException(`Assist provider ${cfg.provider} requires an api_key credential`);
  }
  return cfg.credential;
}

/**
 * SSRF gate for an admin/user-supplied baseUrl (Ollama / Azure / custom endpoint):
 * strict DNS-resolving check in deployed envs, dev carve-out for localhost
 * (ASSIST-OLLAMA-LOCAL). Skipped when no baseUrl (provider default host).
 */
async function buildApiKeyClient<T>(cred: Extract<LlmCredential, { kind: 'api_key' }>, make: (opts: { apiKey: string; baseURL?: string }) => T): Promise<T> {
  if (cred.baseUrl) {
    await assertAssistBaseUrlAllowed(cred.baseUrl);
  }
  return make({ apiKey: cred.apiKey, ...(cred.baseUrl ? { baseURL: cred.baseUrl } : {}) });
}

/**
 * Maps a resolved Assist config (provider + credential) to the concrete
 * {@link LlmProvider} that executes the turn. A plain function so every Assist LLM
 * call site (AssistService, ComponentAssistService, pro-service-quote) can select
 * the provider without DI/constructor wiring. Anthropic + Ollama run on the
 * Anthropic SDK (Ollama = the Anthropic client pointed at a baseUrl); OpenAI runs
 * the Responses API; Bedrock lands in Phase 3.
 */
export async function buildLlmProvider(cfg: ResolvedProviderConfig): Promise<LlmProvider> {
  switch (cfg.provider) {
    case AssistProviderENUM.ANTHROPIC:
    case AssistProviderENUM.OLLAMA:
      return new AnthropicProvider(await buildApiKeyClient(requireApiKey(cfg), (o) => new Anthropic(o)));
    case AssistProviderENUM.OPENAI:
      return new OpenAiProvider(await buildApiKeyClient(requireApiKey(cfg), (o) => new OpenAI(o)));
    default:
      // BEDROCK is added in Phase 3. Fail closed for anything else.
      throw new BadRequestException(`Assist provider ${String(cfg.provider)} is not yet supported`);
  }
}

/**
 * Thin injectable wrapper over {@link buildLlmProvider} with a test-override seam.
 * Services call `buildLlmProvider` directly; this exists for DI consumers + tests.
 */
@Injectable()
export class ProviderFactory {
  private overrideForTest?: LlmProvider;

  /** Test seam — inject a fake LlmProvider. NEVER call from production paths. */
  setOverrideForTest(p: LlmProvider): void {
    this.overrideForTest = p;
  }

  async forResolvedConfig(cfg: ResolvedProviderConfig): Promise<LlmProvider> {
    return this.overrideForTest ?? (await buildLlmProvider(cfg));
  }
}
