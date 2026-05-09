import { Injectable, Logger } from '@nestjs/common';
import type { ModelPricing } from './pricing-table';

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
    const modelsBySlug: Record<string, ModelPricing> = {};
    for (const llm of llms) {
      const models = await this.get<TokenSvcModel[]>(`/v1/catalog/models?llm=${encodeURIComponent(llm.slug)}`);
      for (const m of models) {
        if (!m.isActive || !m.currentPrice) continue;
        modelsBySlug[m.slug] = {
          inputPerMtok: Number(m.currentPrice.inputMicroCentsPerToken) / 100,
          outputPerMtok: Number(m.currentPrice.outputMicroCentsPerToken) / 100,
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
