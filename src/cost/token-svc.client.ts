import { Injectable, Logger } from '@nestjs/common';
import type { ModelPricing } from './pricing-table.js';

export interface CatalogSnapshot {
  modelsBySlug: Record<string, ModelPricing>;
}

interface TokenSvcLlm {
  id: string;
  slug: string;
  displayName: string;
}

interface TokenSvcModelPrice {
  inputMicroCentsPerToken: string;
  outputMicroCentsPerToken: string;
  // Wire field names match token-svc's serialize.ts. Internally we translate
  // "cacheWrite" → "cacheCreation" to align with Anthropic API terminology.
  cacheWriteMicroCentsPerToken: string;
  cacheReadMicroCentsPerToken: string;
  // Non-token rates (STT per audio-second, TTS per character). Optional so an
  // older token-svc that predates these fields still parses.
  audioSecondMicroCents?: string;
  charMicroCents?: string;
}

interface TokenSvcModel {
  slug: string;
  isActive: boolean;
  currentPrice: TokenSvcModelPrice | null;
}

export interface TokenSvcClientConfig {
  baseUrl: string;
  orgKey: string;
  timeoutMs: number;
}

function parseMicroCentsPerToken(raw: string | null | undefined): number | undefined {
  if (raw == null) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n / 100;
}

@Injectable()
export class TokenSvcClient {
  private readonly logger = new Logger(TokenSvcClient.name);
  constructor(private readonly cfg: TokenSvcClientConfig) {}

  isConfigured(): boolean {
    return this.cfg.orgKey.length > 0;
  }

  async fetchCatalogSnapshot(): Promise<CatalogSnapshot> {
    this.logger.debug(`fetching catalog snapshot from ${this.cfg.baseUrl}`);
    const llms = await this.get<TokenSvcLlm[]>('/v1/catalog/llms');

    // svc-16-F2: parallelise per-LLM model fetches with Promise.all so catalog
    // refresh latency is bounded by the slowest single request rather than the
    // sum of all serial requests.
    const perLlmModels = await Promise.all(
      llms.map((llm) => this.get<TokenSvcModel[]>(`/v1/catalog/models?llm=${encodeURIComponent(llm.slug)}`)),
    );

    const modelsBySlug: Record<string, ModelPricing> = {};
    for (const models of perLlmModels) {
      for (const m of models) {
        if (!m.isActive || !m.currentPrice) continue;
        const cacheCreation = parseMicroCentsPerToken(m.currentPrice.cacheWriteMicroCentsPerToken);
        const cacheRead = parseMicroCentsPerToken(m.currentPrice.cacheReadMicroCentsPerToken);
        // Non-token rates use the same /100 scaling (micro-cents/unit → micros/unit).
        const audioSecond = parseMicroCentsPerToken(m.currentPrice.audioSecondMicroCents);
        const perChar = parseMicroCentsPerToken(m.currentPrice.charMicroCents);
        modelsBySlug[m.slug] = {
          inputPerMtok: Number(m.currentPrice.inputMicroCentsPerToken) / 100,
          outputPerMtok: Number(m.currentPrice.outputMicroCentsPerToken) / 100,
          ...(cacheCreation !== undefined ? { cacheCreationPerMtok: cacheCreation } : {}),
          ...(cacheRead !== undefined ? { cacheReadPerMtok: cacheRead } : {}),
          ...(audioSecond !== undefined ? { audioSecondMicros: audioSecond } : {}),
          ...(perChar !== undefined ? { charMicros: perChar } : {}),
        };
      }
    }
    this.logger.debug(`fetched ${llms.length} llms; ${Object.keys(modelsBySlug).length} priced models`);
    return { modelsBySlug };
  }

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.cfg.baseUrl}${path}`, {
      headers: { 'X-Org-Key': this.cfg.orgKey, accept: 'application/json' },
      signal: AbortSignal.timeout(this.cfg.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`token-svc ${path} returned ${res.status}`);
    }
    return res.json() as Promise<T>;
  }
}
