import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AssistOrgConfig, AssistPlatformConfig, Organization, SecretRef } from '@kineticflux/shared-dto';
import { AssistUserConfig } from './entities/assist-user-config.entity.js';
import { CostModule } from '../cost/cost.module.js';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { AssistOrgConfigController } from './controllers/assist-org-config.controller.js';
import { AssistPlatformConfigController } from './controllers/assist-platform-config.controller.js';
import { AssistUserConfigController } from './controllers/assist-user-config.controller.js';
import { AssistConfigService } from './services/assist-config.service.js';
import { AssistModelRegistryService } from './services/assist-model-registry.service.js';
import { AssistUserConfigService } from './services/assist-user-config.service.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([AssistPlatformConfig, AssistOrgConfig, AssistUserConfig, Organization, SecretRef]),
    TypeOrmModule.forFeature([AssistPlatformConfig, AssistOrgConfig, AssistUserConfig, Organization, SecretRef], 'read'),
    SecretRefsModule,
    CostModule,
  ],
  providers: [AssistConfigService, AssistModelRegistryService, AssistUserConfigService, KFEventEmitterV2],
  controllers: [AssistPlatformConfigController, AssistOrgConfigController, AssistUserConfigController],
  exports: [AssistConfigService, AssistUserConfigService],
})
export class AssistConfigModule {}
