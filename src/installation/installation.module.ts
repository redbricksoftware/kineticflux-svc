import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { MailModule } from '../mail/mail.module.js';
import { OrganizationModule } from '../organization/organization.module.js';
import { PlatformModule } from '../platform/platform.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { InstallationController } from './controllers/installation.controller.js';
import { FirstAccountService } from './services/firstAccount.service.js';

@Module({
  imports: [AuthModule, MailModule, OrganizationModule, PlatformModule],
  providers: [FirstAccountService, KFEventEmitterV2],
  controllers: [InstallationController],
})
export class InstallationModule {}
