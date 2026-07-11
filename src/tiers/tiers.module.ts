import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FlowRun, Organization, TierOrgConfig } from '@kineticflux/shared-dto';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { OrgTierConfigController } from './controllers/orgTierConfig.controller.js';
import { InternalResolveTierController } from './controllers/internalResolveTier.controller.js';
import { TierRegistryAdminController } from './controllers/tierRegistryAdmin.controller.js';
import { TierPublicController } from './controllers/tierPublic.controller.js';
import { TierServedModelController } from './controllers/tierServedModel.controller.js';
import { TierOrgConfigService } from './services/tier-org-config.service.js';
import { ProviderAllowlistService } from './services/provider-allowlist.service.js';
import { PlatformLlmCredentialService } from './services/platform-llm-credential.service.js';
import { TierResolutionService } from './services/tier-resolution.service.js';
import { StaticNeedValidationService } from './services/static-need-validation.service.js';
import { TierPublicViewService } from './services/tier-public-view.service.js';
import { ServedModelService } from './services/served-model.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([TierOrgConfig, Organization]), TypeOrmModule.forFeature([TierOrgConfig, Organization], 'read'), TypeOrmModule.forFeature([FlowRun], 'read'), TokenSvcModule],
  providers: [TierOrgConfigService, ProviderAllowlistService, PlatformLlmCredentialService, TierResolutionService, StaticNeedValidationService, TierPublicViewService, ServedModelService, KFEventEmitterV2],
  controllers: [OrgTierConfigController, InternalResolveTierController, TierRegistryAdminController, TierPublicController, TierServedModelController],
  exports: [TierOrgConfigService, ProviderAllowlistService, PlatformLlmCredentialService, TierResolutionService, StaticNeedValidationService, TierPublicViewService, ServedModelService],
})
export class TiersModule {}
