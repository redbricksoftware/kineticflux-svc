import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ZendeskInstallation } from '@kineticflux/shared-dto/dist/connectors/zendesk-installation.entity';
// Controllers + services land in S3/S5/S6/S7
// import { ZendeskController } from './zendesk.controller';
// import { InternalZendeskController } from './internal-zendesk.controller';
// import { ZendeskEventsTriggerController } from './zendesk-events-trigger.controller';
// import { ZendeskInstallationsService } from './zendesk-installations.service';

@Module({
  imports: [TypeOrmModule.forFeature([ZendeskInstallation]), TypeOrmModule.forFeature([ZendeskInstallation], 'read')],
  controllers: [
    // ZendeskController,
    // InternalZendeskController,
    // ZendeskEventsTriggerController,
  ],
  providers: [
    // ZendeskInstallationsService,
  ],
  exports: [
    // ZendeskInstallationsService,
  ],
})
export class ZendeskModule {}
