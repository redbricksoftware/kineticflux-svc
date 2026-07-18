import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { LlmCredential } from '../dto/llmCredential.type.js';

/**
 * Resolves KF PLATFORM LLM credentials for KF-tier execution. These are the
 * crown jewels: platform-level secrets, resolved JIT per run, forwarded ONLY to
 * the cloud worker in the resolve-tier response, NEVER persisted/logged/streamed,
 * NEVER delivered to an on-prem agent. Fail-closed when a required key is absent.
 */
@Injectable()
export class PlatformLlmCredentialService {
  constructor(private readonly config: ConfigService) {}

  resolveFor(provider: string): LlmCredential {
    switch (provider) {
      case 'anthropic':
        return this.apiKey('anthropic', 'KF_TIER_ANTHROPIC_KEY', 'KF_TIER_ANTHROPIC_BASE_URL');
      case 'openai':
        return this.apiKey('openai', 'KF_TIER_OPENAI_KEY', 'KF_TIER_OPENAI_BASE_URL');
      case 'aws-bedrock': {
        const region = this.require('aws-bedrock', 'KF_TIER_BEDROCK_REGION');
        const accessKeyId = this.config.get<string>('KF_TIER_BEDROCK_ACCESS_KEY_ID');
        const secretAccessKey = this.config.get<string>('KF_TIER_BEDROCK_SECRET_ACCESS_KEY');
        // Explicit keys optional — absent falls back to the worker's default AWS chain (IRSA).
        return { kind: 'aws', region, ...(accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : {}) };
      }
      default:
        throw new ServiceUnavailableException(`No KF platform key configured for provider '${provider}' (KF tiers support anthropic / openai / aws-bedrock).`);
    }
  }

  private apiKey(provider: string, keyVar: string, baseUrlVar: string): LlmCredential {
    const apiKey = this.require(provider, keyVar);
    const baseUrl = this.config.get<string>(baseUrlVar) ?? null;
    return { kind: 'api_key', apiKey, baseUrl };
  }

  private require(provider: string, keyVar: string): string {
    const v = this.config.get<string>(keyVar);
    if (!v) throw new ServiceUnavailableException(`KF platform key for '${provider}' is not configured (${keyVar}).`);
    return v;
  }
}
