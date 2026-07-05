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
 * key + optional baseUrl. Consumers derive the factory's LlmCredential at the
 * call boundary in Phase 1 (Anthropic-only); Phase 3 moves credential
 * construction into the resolver once AWS (Bedrock) credentials exist.
 */
export function apiKeyCredential(apiKey: string, baseUrl: string | null): Extract<LlmCredential, { kind: 'api_key' }> {
  return { kind: 'api_key', apiKey, baseUrl };
}

/**
 * Maps a resolved Assist config (provider + credential) to the concrete
 * {@link LlmProvider} that executes the turn. This replaces the two inline
 * `buildClient()` methods (AssistService, ComponentAssistService). Anthropic and
 * Ollama both run on the Anthropic SDK today (Ollama = the Anthropic client
 * pointed at an admin-supplied baseUrl); OpenAI + Bedrock land in Phases 2/3.
 */
@Injectable()
export class ProviderFactory {
  private overrideForTest?: LlmProvider;

  /** Test seam — inject a fake LlmProvider. NEVER call from production paths. */
  setOverrideForTest(p: LlmProvider): void {
    this.overrideForTest = p;
  }

  async forResolvedConfig(cfg: ResolvedProviderConfig): Promise<LlmProvider> {
    if (this.overrideForTest) return this.overrideForTest;

    switch (cfg.provider) {
      case AssistProviderENUM.ANTHROPIC:
      case AssistProviderENUM.OLLAMA: {
        if (cfg.credential.kind !== 'api_key') {
          throw new BadRequestException(`Assist provider ${cfg.provider} requires an api_key credential`);
        }
        return new AnthropicProvider(await this.buildAnthropicClient(cfg.credential));
      }
      case AssistProviderENUM.OPENAI: {
        if (cfg.credential.kind !== 'api_key') {
          throw new BadRequestException(`Assist provider ${cfg.provider} requires an api_key credential`);
        }
        return new OpenAiProvider(await this.buildOpenAiClient(cfg.credential));
      }
      default:
        // BEDROCK is added in Phase 3. Fail closed for anything else.
        throw new BadRequestException(`Assist provider ${cfg.provider} is not yet supported`);
    }
  }

  private async buildOpenAiClient(cred: Extract<LlmCredential, { kind: 'api_key' }>): Promise<OpenAI> {
    // BYO OpenAI uses the default host (api.openai.com); baseUrl is reserved for a
    // future Azure/custom endpoint. If ever set, gate it like the Anthropic path.
    if (cred.baseUrl) {
      await assertAssistBaseUrlAllowed(cred.baseUrl);
    }
    return new OpenAI({ apiKey: cred.apiKey, ...(cred.baseUrl ? { baseURL: cred.baseUrl } : {}) });
  }

  private async buildAnthropicClient(cred: Extract<LlmCredential, { kind: 'api_key' }>): Promise<Anthropic> {
    // SSRF gate for an admin/user-supplied baseUrl (Ollama / custom endpoint):
    // strict DNS-resolving check in deployed envs, dev carve-out for localhost —
    // the same policy AssistService.buildClient used (ASSIST-OLLAMA-LOCAL).
    if (cred.baseUrl) {
      await assertAssistBaseUrlAllowed(cred.baseUrl);
    }
    return new Anthropic({ apiKey: cred.apiKey, ...(cred.baseUrl ? { baseURL: cred.baseUrl } : {}) });
  }
}
