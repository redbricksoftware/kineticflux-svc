import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AuthModule } from '../auth/auth.module';
import { AlertsModule } from '../alerts/alerts.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { TokenWebhookConfig } from './entities/token-webhook-config.entity';
import { TokenSvcProvisioningService } from './services/token-svc-provisioning.service';
import { TokenSvcClientService } from './services/token-svc-client.service';
import { OrgKeyResolverService } from './services/org-key-resolver.service';
import { TokenWebhookSignatureGuard } from './guards/token-webhook-signature.guard';
import { TokenWebhookController } from './controllers/token-webhook.controller';

const ENTITIES = [TokenWebhookConfig];

@Module({
  imports: [
    AuthModule,
    AlertsModule,
    ConfigModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  controllers: [TokenWebhookController],
  providers: [
    KFEventEmitterV2,
    TokenSvcProvisioningService,
    TokenSvcClientService,
    OrgKeyResolverService,
    TokenWebhookSignatureGuard,
  ],
  exports: [TokenSvcProvisioningService, TokenSvcClientService, OrgKeyResolverService],
})
export class TokenSvcModule {}
