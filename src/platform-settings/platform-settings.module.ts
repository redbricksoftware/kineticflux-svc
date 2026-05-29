import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PlatformSetting } from '@kineticflux/shared-dto';
import { PlatformSettingsService } from './services/platform-settings.service.js';
import { PlatformSettingsController } from './controllers/platform-settings.controller.js';

@Module({
  imports: [
    TypeOrmModule.forFeature([PlatformSetting]),
    TypeOrmModule.forFeature([PlatformSetting], 'read'),
  ],
  controllers: [PlatformSettingsController],
  providers: [PlatformSettingsService],
  exports: [PlatformSettingsService],
})
export class PlatformSettingsModule {}
