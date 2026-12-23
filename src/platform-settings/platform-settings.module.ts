import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PlatformSetting } from '@kineticflux/shared-dto';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { PlatformSettingsService } from './services/platform-settings.service.js';
import { PlatformSettingsController } from './controllers/platform-settings.controller.js';

@Module({
  imports: [TypeOrmModule.forFeature([PlatformSetting]), TypeOrmModule.forFeature([PlatformSetting], 'read')],
  controllers: [PlatformSettingsController],
  providers: [KFEventEmitterV2, PlatformSettingsService],
  exports: [PlatformSettingsService],
})
export class PlatformSettingsModule {}
