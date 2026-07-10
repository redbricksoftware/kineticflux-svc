import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Organization, TierOrgConfig } from '@kineticflux/shared-dto';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { OrgTierConfigController } from './controllers/orgTierConfig.controller.js';
import { TierOrgConfigService } from './services/tier-org-config.service.js';
import { ProviderAllowlistService } from './services/provider-allowlist.service.js';
import { PlatformLlmCredentialService } from './services/platform-llm-credential.service.js';
import { TierResolutionService } from './services/tier-resolution.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([TierOrgConfig, Organization]), TypeOrmModule.forFeature([TierOrgConfig, Organization], 'read'), TokenSvcModule],
  providers: [TierOrgConfigService, ProviderAllowlistService, PlatformLlmCredentialService, TierResolutionService, KFEventEmitterV2],
  controllers: [OrgTierConfigController],
  exports: [TierOrgConfigService, ProviderAllowlistService, PlatformLlmCredentialService, TierResolutionService],
})
export class TiersModule {}
