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

/**
 * token-svc's list-endpoint envelope. Every `/v1/catalog/*` list route wraps its
 * rows in `{items, nextCursor}` (token-svc src/catalog/controllers/public-catalog.controller.ts
 * → `{ items: items.map(serialize...), nextCursor }`) — a bare array is
 * out-of-spec and never returned. Verified live 2026-08-04 against token-svc
 * `14c872074508b693f2c1caf88162c376c25cce9b`.
 */
interface TokenSvcListEnvelope<T> {
  items: T[];
  nextCursor: string | null;
}

export interface TokenSvcClientConfig {
  baseUrl: string;
  /** Org-scoped key. Sent as `Authorization: Bearer <orgKey>`. Preferred over adminKey when set. */
  orgKey: string;
  /**
   * Platform admin key. Sent as `X-Admin-Key: <adminKey>`. Fallback auth when no
   * org key is configured, so the pricing refresh still runs off the admin
   * credential svc already holds for its other token-svc calls
   * (see `token-svc/services/token-svc-client.service.ts`).
   */
  adminKey: string;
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
    return this.cfg.orgKey.length > 0 || this.cfg.adminKey.length > 0;
  }

  async fetchCatalogSnapshot(): Promise<CatalogSnapshot> {
    this.logger.debug(`fetching catalog snapshot from ${this.cfg.baseUrl}`);
    const llms = (await this.get<TokenSvcListEnvelope<TokenSvcLlm>>('/v1/catalog/llms')).items;

    // svc-16-F2: parallelise per-LLM model fetches with Promise.all so catalog
    // refresh latency is bounded by the slowest single request rather than the
    // sum of all serial requests.
    const perLlmModels = await Promise.all(
      llms.map((llm) => this.get<TokenSvcListEnvelope<TokenSvcModel>>(`/v1/catalog/models?llm=${encodeURIComponent(llm.slug)}`).then((r) => r.items)),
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

  /**
   * token-svc's `OrgOrAdminApiKeyGuard` recognizes exactly two auth schemes —
   * `X-Admin-Key: <adminKey>` (admin scope) or `Authorization: Bearer
   * tok_live_...` (org scope) — and nothing else; there is no `X-Org-Key`
   * header anywhere in token-svc (verified against token-svc
   * src/auth/guards/org-or-admin-api-key.guard.ts). The org key is preferred
   * (least privilege) when set; the admin key is the fallback.
   */
  private authHeaders(): Record<string, string> {
    if (this.cfg.orgKey) return { Authorization: `Bearer ${this.cfg.orgKey}` };
    if (this.cfg.adminKey) return { 'X-Admin-Key': this.cfg.adminKey };
    throw new Error('TokenSvcClient: neither TOKEN_SVC_ORG_KEY nor TOKEN_SVC_ADMIN_KEY is configured');
  }

  private async get<T>(path: string): Promise<T> {
    const res = await fetch(`${this.cfg.baseUrl}${path}`, {
      headers: { ...this.authHeaders(), accept: 'application/json' },
      signal: AbortSignal.timeout(this.cfg.timeoutMs),
    });
    if (!res.ok) {
      throw new Error(`token-svc ${path} returned ${res.status}`);
    }
    return res.json() as Promise<T>;
  }
}
