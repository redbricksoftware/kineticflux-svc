import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, SecretRef, Trigger, WebhookDelivery } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { RunsModule } from '../runs/runs.module';
import { SecretRefsModule } from '../secretRefs/secretRefs.module';
import { KFEventEmitterV2 } from '../shared/events/ibEventEmitterV2.service';
import { TriggersAdminController } from './controllers/triggersAdmin.controller';
import { WebhooksController } from './controllers/webhooks.controller';
import { TriggerCrudService } from './services/triggerCrud.service';
import { TriggerSignatureService } from './services/triggerSignature.service';
import { WebhookDeliveryService } from './services/webhookDelivery.service';
import { WebhookIngressService } from './services/webhookIngress.service';
import { AdpSharedSecretStrategy } from './strategies/adpSharedSecret.strategy';
import { HmacSha256Strategy } from './strategies/hmacSha256.strategy';
import { NoneStrategy } from './strategies/none.strategy';

const ENTITIES = [Trigger, WebhookDelivery, Flow, SecretRef];

@Module({
  imports: [
    AuthModule,
    RunsModule,
    SecretRefsModule,
    TypeOrmModule.forFeature(ENTITIES),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
  ],
  controllers: [TriggersAdminController, WebhooksController],
  providers: [
    HmacSha256Strategy,
    AdpSharedSecretStrategy,
    NoneStrategy,
    TriggerSignatureService,
    WebhookDeliveryService,
    WebhookIngressService,
    TriggerCrudService,
    KFEventEmitterV2,
  ],
  exports: [TriggerCrudService, WebhookIngressService],
})
export class TriggersModule {}
