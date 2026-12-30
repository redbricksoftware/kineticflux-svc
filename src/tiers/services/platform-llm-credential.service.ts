import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { LlmCredential } from '../dto/llmCredential.type.js';
import { missingKeySettings, TIER_PROVIDERS } from '../platformKeys.js';

/**
 * Resolves KF PLATFORM LLM credentials for KF-tier execution. These are the
 * crown jewels: platform-level secrets, resolved JIT per run, forwarded ONLY to
 * the cloud worker in the resolve-tier response, NEVER persisted/logged/streamed,
 * NEVER delivered to an on-prem agent. Fail-closed when a required key is absent.
 */
@Injectable()
export class PlatformLlmCredentialService {
  constructor(private readonly config: ConfigService) {}

  /** The settings that are missing for this vendor; null when a tier cannot use it at all. */
  missingFor(provider: string): readonly string[] | null {
    return missingKeySettings(provider, (name) => this.config.get<string>(name));
  }

  resolveFor(provider: string): LlmCredential {
    const missing = this.missingFor(provider);
    if (missing === null) throw new ServiceUnavailableException(`No KF platform key configured for provider '${provider}' (KF tiers support ${TIER_PROVIDERS.join(' / ')}).`);
    if (missing.length > 0) throw new ServiceUnavailableException(`KF platform key for '${provider}' is not configured (${missing.join(', ')}).`);
    if (provider === 'aws-bedrock') {
      return { kind: 'aws', region: this.setting('KF_TIER_BEDROCK_REGION'), accessKeyId: this.setting('KF_TIER_BEDROCK_ACCESS_KEY_ID'), secretAccessKey: this.setting('KF_TIER_BEDROCK_SECRET_ACCESS_KEY') };
    }
    const prefix = provider === 'anthropic' ? 'KF_TIER_ANTHROPIC' : 'KF_TIER_OPENAI';
    return { kind: 'api_key', apiKey: this.setting(`${prefix}_KEY`), baseUrl: this.config.get<string>(`${prefix}_BASE_URL`) || null };
  }

  private setting(name: string): string {
    return this.config.get<string>(name) ?? '';
  }
}
