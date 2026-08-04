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
      this.logger.log('token-svc not configured (TOKEN_SVC_ORG_KEY and TOKEN_SVC_ADMIN_KEY both empty); using BOOTSTRAP_PRICING and skipping refresh timer');
      return;
    }
    await this.refresh();
    this.timer = setInterval(() => {
      this.refresh().catch((err) => this.logger.warn(`refresh tick threw: ${(err as Error).message}`));
    }, this.cfg.ttlMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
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
      // SVC-BUG-278: a 200 carrying an EMPTY catalog is a FAILURE, not a truth.
      // token-svc can legitimately return `[]` when every model flips
      // isActive:false / loses currentPrice (both filtered at
      // token-svc.client.ts) or when the org key is scoped wrong. Assigning it
      // unconditionally replaced a good snapshot with `{}`, so `lookup()`
      // returned null for EVERY model and all svc-side cost display/estimates —
      // plus the persisted costMicros on flow_runs / FlowRunVertexResult — read
      // $0 platform-wide, announced only by an info log reading "0 models".
      // Treat it exactly like the error branch: keep the last good snapshot
      // (or BOOTSTRAP on boot) and WARN so it is alertable.
      //
      // Billing/enforcement is unaffected either way (token-svc bills on raw
      // token counts from its own catalog), so this is a display/observability
      // integrity fix, not a spend-bypass fix.
      if (Object.keys(next.modelsBySlug).length === 0) {
        this.failStale('token-svc returned an EMPTY pricing catalog (0 models)');
        return;
      }
      this.snapshot = next.modelsBySlug;
      this.logger.log(`pricing cache refreshed: ${Object.keys(next.modelsBySlug).length} models`);
    } catch (err) {
      this.failStale(`token-svc refresh failed (${(err as Error).message})`);
    }
  }

  /**
   * The shared "don't trust this response" path: keep whatever pricing we
   * already have, or seed BOOTSTRAP_PRICING when we have none yet (boot). Always
   * WARN — an operator must be able to alert on a stale/bootstrapped catalog,
   * which was the missing half of SVC-BUG-278 (the empty-catalog case logged at
   * `log` level and looked like a successful refresh).
   */
  private failStale(reason: string): void {
    if (Object.keys(this.snapshot).length === 0) {
      this.snapshot = { ...BOOTSTRAP_PRICING };
      this.logger.warn(`${reason}; no usable snapshot yet — falling back to BOOTSTRAP_PRICING`);
    } else {
      this.logger.warn(`${reason}; keeping previous snapshot (fail-stale)`);
    }
  }
}
