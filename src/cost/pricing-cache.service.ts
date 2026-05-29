import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { BOOTSTRAP_PRICING, type ModelPricing } from './pricing-table.js';
import { TokenSvcClient } from './token-svc.client.js';

export interface PricingCacheConfig {
  ttlMs: number;
}

@Injectable()
export class PricingCacheService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PricingCacheService.name);
  private snapshot: Record<string, ModelPricing> = {};
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly client: TokenSvcClient,
    private readonly cfg: PricingCacheConfig,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.client.isConfigured()) {
      this.snapshot = { ...BOOTSTRAP_PRICING };
      this.logger.log('token-svc not configured (TOKEN_SVC_ORG_KEY empty); using BOOTSTRAP_PRICING and skipping refresh timer');
      return;
    }
    await this.refresh();
    this.timer = setInterval(() => {
      this.refresh().catch((err) => this.logger.warn(`refresh tick threw: ${(err as Error).message}`));
    }, this.cfg.ttlMs);
    this.timer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  lookup(modelId: string): ModelPricing | null {
    return this.snapshot[modelId] ?? null;
  }

  isKnown(modelId: string): boolean {
    return modelId in this.snapshot;
  }

  list(): Array<{ id: string; inputPerMtok: number; outputPerMtok: number }> {
    return Object.entries(this.snapshot).map(([id, p]) => ({ id, inputPerMtok: p.inputPerMtok, outputPerMtok: p.outputPerMtok }));
  }

  async forceRefresh(): Promise<void> {
    await this.refresh();
  }

  private async refresh(): Promise<void> {
    try {
      const next = await this.client.fetchCatalogSnapshot();
      this.snapshot = next.modelsBySlug;
      this.logger.log(`pricing cache refreshed: ${Object.keys(next.modelsBySlug).length} models`);
    } catch (err) {
      if (Object.keys(this.snapshot).length === 0) {
        this.snapshot = { ...BOOTSTRAP_PRICING };
        this.logger.warn(`token-svc unreachable on boot; falling back to BOOTSTRAP_PRICING (${(err as Error).message})`);
      } else {
        this.logger.warn(`token-svc refresh failed; keeping previous snapshot (${(err as Error).message})`);
      }
    }
  }
}
