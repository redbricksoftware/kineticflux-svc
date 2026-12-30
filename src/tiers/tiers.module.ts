import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowRun, FlowRunVertexResult, Organization, TierOrgConfig } from '@kineticflux/shared-dto';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { OrgTierConfigController } from './controllers/orgTierConfig.controller.js';
import { InternalResolveTierController } from './controllers/internalResolveTier.controller.js';
import { TierRegistryAdminController } from './controllers/tierRegistryAdmin.controller.js';
import { TierRoutingAdminController } from './controllers/tierRoutingAdmin.controller.js';
import { TierPublicController } from './controllers/tierPublic.controller.js';
import { TierServedModelController } from './controllers/tierServedModel.controller.js';
import { TierRouting } from './entities/tier-routing.entity.js';
import { TierRoutingService } from './services/tier-routing.service.js';
import { TierOrgConfigService } from './services/tier-org-config.service.js';
import { ProviderAllowlistService } from './services/provider-allowlist.service.js';
import { PlatformLlmCredentialService } from './services/platform-llm-credential.service.js';
import { TierResolutionService } from './services/tier-resolution.service.js';
import { StaticNeedValidationService } from './services/static-need-validation.service.js';
import { TierPublicViewService } from './services/tier-public-view.service.js';
import { ServedModelService } from './services/served-model.service.js';

@Module({
  // FlowRun on BOTH connections: InternalResolveTierController's bootstrap
  // lookup reads the replica and falls back to the PRIMARY on a miss
  // (RES-SVC-12r). Registering only 'read' leaves the controller unresolvable,
  // which fails the whole AppModule rather than just this route.
  imports: [
    TypeOrmModule.forFeature([TierOrgConfig, TierRouting, Organization]),
    TypeOrmModule.forFeature([TierOrgConfig, TierRouting, Organization], 'read'),
    TypeOrmModule.forFeature([FlowRun]),
    TypeOrmModule.forFeature([FlowRun, FlowRunVertexResult], 'read'),
    TokenSvcModule,
  ],
  providers: [TierRoutingService, TierOrgConfigService, ProviderAllowlistService, PlatformLlmCredentialService, TierResolutionService, StaticNeedValidationService, TierPublicViewService, ServedModelService, KFEventEmitterV2],
  controllers: [OrgTierConfigController, InternalResolveTierController, TierRoutingAdminController, TierRegistryAdminController, TierPublicController, TierServedModelController],
  exports: [TierRoutingService, TierOrgConfigService, ProviderAllowlistService, PlatformLlmCredentialService, TierResolutionService, StaticNeedValidationService, TierPublicViewService, ServedModelService],
})
export class TiersModule {}
