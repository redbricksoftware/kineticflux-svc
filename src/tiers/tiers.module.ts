import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Organization, TierOrgConfig } from '@kineticflux/shared-dto';
import { TokenSvcModule } from '../token-svc/token-svc.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { OrgTierConfigController } from './controllers/orgTierConfig.controller.js';
import { TierOrgConfigService } from './services/tier-org-config.service.js';
import { ProviderAllowlistService } from './services/provider-allowlist.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([TierOrgConfig, Organization]), TypeOrmModule.forFeature([TierOrgConfig, Organization], 'read'), TokenSvcModule],
  providers: [TierOrgConfigService, ProviderAllowlistService, KFEventEmitterV2],
  controllers: [OrgTierConfigController],
  exports: [TierOrgConfigService, ProviderAllowlistService],
})
export class TiersModule {}
