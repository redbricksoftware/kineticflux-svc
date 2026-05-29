// svc/src/cost/cost.module.ts
import { Module, OnModuleInit } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '@kineticflux/runner';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import { CostEstimatorService } from './cost-estimator.service.js';
import { CostEstimatorController } from './cost-estimator.controller.js';
import { PricingCacheAdminController } from './pricing-cache-admin.controller.js';
import { PricingCacheService, type PricingCacheConfig } from './pricing-cache.service.js';
import { TokenSvcClient, type TokenSvcClientConfig } from './token-svc.client.js';
import { FlowSampleSizesService } from './flow-sample-sizes.service.js';

const TOKEN_SVC_CLIENT_CONFIG = 'TOKEN_SVC_CLIENT_CONFIG';
const PRICING_CACHE_CONFIG = 'PRICING_CACHE_CONFIG';

@Module({
  imports: [TypeOrmModule.forFeature([Flow, FlowRun, FlowRunVertexResult], 'read')],
  providers: [
    {
      provide: TOKEN_SVC_CLIENT_CONFIG,
      useFactory: (): TokenSvcClientConfig => ({
        baseUrl: process.env.TOKEN_SVC_BASE_URL ?? 'http://localhost:3001',
        orgKey: process.env.TOKEN_SVC_ORG_KEY ?? '',
        timeoutMs: 5000,
      }),
    },
    {
      provide: TokenSvcClient,
      inject: [TOKEN_SVC_CLIENT_CONFIG],
      useFactory: (cfg: TokenSvcClientConfig) => new TokenSvcClient(cfg),
    },
    {
      provide: PRICING_CACHE_CONFIG,
      useFactory: (): PricingCacheConfig => ({
        ttlMs: Number(process.env.PRICING_CACHE_TTL_MS ?? 15 * 60 * 1000),
      }),
    },
    {
      provide: PricingCacheService,
      inject: [TokenSvcClient, PRICING_CACHE_CONFIG],
      useFactory: (client: TokenSvcClient, cfg: PricingCacheConfig) => new PricingCacheService(client, cfg),
    },
    CostEstimatorService,
    FlowSampleSizesService,
  ],
  controllers: [CostEstimatorController, PricingCacheAdminController],
  exports: [CostEstimatorService, PricingCacheService, FlowSampleSizesService],
})
export class CostModule implements OnModuleInit {
  constructor(private readonly svc: CostEstimatorService) {}

  onModuleInit() {
    const manifestById: Record<string, ComponentManifestDTO> = {};
    for (const m of ALL_MANIFESTS) manifestById[m.componentId] = m;
    this.svc.setManifests(manifestById);
  }
}
