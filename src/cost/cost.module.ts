// svc/src/cost/cost.module.ts
import { Module, OnModuleInit } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Flow, FlowRun, FlowRunVertexResult } from '@kineticflux/shared-dto';
import { ALL_MANIFESTS } from '../catalog/catalog.js';
import type { ComponentManifestDTO } from '@kineticflux/shared-dto';
import { CostEstimatorService } from './cost-estimator.service.js';
import { CostEstimatorController } from './cost-estimator.controller.js';
import { PricingCacheAdminController } from './pricing-cache-admin.controller.js';
import { PricingCacheService, type PricingCacheConfig } from './pricing-cache.service.js';
import { TokenSvcClient, type TokenSvcClientConfig } from './token-svc.client.js';
import { FlowSampleSizesService } from './flow-sample-sizes.service.js';
import { requirePosIntEnv } from '../shared/config/requirePosIntEnv.js';
import { isTokenSvcEnabled } from '../shared/config/optionalServices.js';

const TOKEN_SVC_CLIENT_CONFIG = 'TOKEN_SVC_CLIENT_CONFIG';
const PRICING_CACHE_CONFIG = 'PRICING_CACHE_CONFIG';

/** Default refresh interval: 15 minutes in ms. */
const DEFAULT_PRICING_CACHE_TTL_MS = 15 * 60 * 1000;

/** Maximum entries kept in the TtlCache to bound memory. */
export const PRICING_CACHE_MAX_ENTRIES = 500;

@Module({
  imports: [TypeOrmModule.forFeature([Flow, FlowRun, FlowRunVertexResult], 'read'), ConfigModule],
  providers: [
    {
      provide: TOKEN_SVC_CLIENT_CONFIG,
      inject: [ConfigService],
      // W13 (PATTERN-CONFIG): read env through ConfigService rather than raw
      // `process.env`, so these become a single injectable config surface.
      //
      // SVC-PERF-027 correction: the previous wording here claimed the values
      // "participate in NestJS config validation and fail-fast on missing vars".
      // They do NOT — `ConfigModule.forRoot()` (app.module.ts) declares no
      // `validationSchema`, so `config.get` is a plain env read. Each value that
      // needs validation must therefore validate ITSELF at factory time, which
      // is what `requirePosIntEnv` does for the TTL below. Both remaining
      // defaults here are deliberate, non-destructive fallbacks.
      useFactory: (config: ConfigService): TokenSvcClientConfig => ({
        baseUrl: config.get<string>('TOKEN_SVC_BASE_URL') ?? 'http://localhost:3001',
        orgKey: (isTokenSvcEnabled() && config.get<string>('TOKEN_SVC_ORG_KEY')) || '',
        // Fallback auth (SVC-BUG: pricing refresh dead when only the admin key
        // is set) — see TokenSvcClient.authHeaders.
        adminKey: (isTokenSvcEnabled() && config.get<string>('TOKEN_SVC_ADMIN_KEY')) || '',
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
      inject: [ConfigService],
      useFactory: (config: ConfigService): PricingCacheConfig => ({
        // SVC-BUG-208 sweep: fail CLOSED on a malformed TTL. `Number(env ?? default)`
        // fails open — a typo like "15m" → NaN would poison every cache freshness
        // comparison. Refuse to construct the module on a bad operator-set value.
        ttlMs: requirePosIntEnv('PRICING_CACHE_TTL_MS', config.get<string>('PRICING_CACHE_TTL_MS'), DEFAULT_PRICING_CACHE_TTL_MS),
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
