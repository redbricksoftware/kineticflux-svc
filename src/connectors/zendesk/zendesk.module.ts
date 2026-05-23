import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Redis } from 'ioredis';
import { ZendeskInstallation } from '@kineticflux/shared-dto/dist/connectors/zendesk-installation.entity';
import { Trigger } from '@kineticflux/shared-dto';
import { ZendeskInstallationsService, ZENDESK_OAUTH_CLIENT_ID, ZENDESK_OAUTH_CLIENT_SECRET } from './zendesk-installations.service';
import { SecretRefsModule } from '../../secretRefs/secretRefs.module';
import { RunsModule } from '../../runs/runs.module';
import { ZendeskController, OAUTH_STATE_HMAC_SECRET, SVC_PUBLIC_URL } from './zendesk.controller';
import { KFEventEmitterV2 } from '../../shared/events/ibEventEmitterV2.service';
import { InternalZendeskController } from './internal-zendesk.controller';
import { ZendeskEventsTriggerController } from './zendesk-events-trigger.controller';
import { IB_REDIS_CLIENT } from '../../runEvents/services/runEvents.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([ZendeskInstallation, Trigger]),
    TypeOrmModule.forFeature([ZendeskInstallation, Trigger], 'read'),
    SecretRefsModule,
    RunsModule,
  ],
  controllers: [
    ZendeskController,
    InternalZendeskController,
    ZendeskEventsTriggerController,
  ],
  providers: [
    ZendeskInstallationsService,
    KFEventEmitterV2,
    {
      provide: ZENDESK_OAUTH_CLIENT_ID,
      useFactory: () => process.env.ZENDESK_CLIENT_ID ?? '',
    },
    {
      provide: ZENDESK_OAUTH_CLIENT_SECRET,
      useFactory: () => process.env.ZENDESK_CLIENT_SECRET ?? '',
    },
    {
      provide: OAUTH_STATE_HMAC_SECRET,
      useFactory: () => process.env.OAUTH_STATE_HMAC_SECRET ?? '',
    },
    {
      provide: SVC_PUBLIC_URL,
      useFactory: () => process.env.SVC_PUBLIC_URL ?? 'http://localhost:3000',
    },
    // SF-3: Redis for single-use OAuth state nonce enforcement.
    // Same per-module Redis-factory pattern used by connectors.module.ts and triggers.module.ts.
    {
      provide: IB_REDIS_CLIENT,
      useFactory: () =>
        new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379', {
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
        }),
    },
  ],
  exports: [ZendeskInstallationsService],
})
export class ZendeskModule {}
