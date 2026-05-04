import { forwardRef, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AssistOrgConfig, AssistPlatformConfig, Organization, SecretRef } from '@kineticflux/shared-dto';
import { AssistModule } from '../assist/assist.module';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { AssistOrgConfigController } from './controllers/assist-org-config.controller';
import { AssistPlatformConfigController } from './controllers/assist-platform-config.controller';
import { AssistConfigService } from './services/assist-config.service';
import { AssistModelRegistryService } from './services/assist-model-registry.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([AssistPlatformConfig, AssistOrgConfig, Organization, SecretRef]),
    TypeOrmModule.forFeature([AssistPlatformConfig, AssistOrgConfig, Organization, SecretRef], 'read'),
    SecretRefsModule,
    forwardRef(() => AssistModule),
  ],
  providers: [AssistConfigService, AssistModelRegistryService, KFEventEmitterV2],
  controllers: [AssistPlatformConfigController, AssistOrgConfigController],
  exports: [AssistConfigService],
})
export class AssistConfigModule {}
