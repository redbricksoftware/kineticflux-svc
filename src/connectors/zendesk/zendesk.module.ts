import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ZendeskInstallation } from '@kineticflux/shared-dto/dist/connectors/zendesk-installation.entity';
import { ZendeskInstallationsService, ZENDESK_OAUTH_CLIENT_ID, ZENDESK_OAUTH_CLIENT_SECRET } from './zendesk-installations.service';
import { SecretRefsModule } from '../../secretRefs/secretRefs.module';
// Controllers land in S5/S6/S7
// import { ZendeskController } from './zendesk.controller';
// import { InternalZendeskController } from './internal-zendesk.controller';
// import { ZendeskEventsTriggerController } from './zendesk-events-trigger.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([ZendeskInstallation]),
    TypeOrmModule.forFeature([ZendeskInstallation], 'read'),
    SecretRefsModule,
  ],
  controllers: [
    // ZendeskController,
    // InternalZendeskController,
    // ZendeskEventsTriggerController,
  ],
  providers: [
    ZendeskInstallationsService,
    {
      provide: ZENDESK_OAUTH_CLIENT_ID,
      useFactory: () => process.env.ZENDESK_CLIENT_ID ?? '',
    },
    {
      provide: ZENDESK_OAUTH_CLIENT_SECRET,
      useFactory: () => process.env.ZENDESK_CLIENT_SECRET ?? '',
    },
  ],
  exports: [ZendeskInstallationsService],
})
export class ZendeskModule {}
