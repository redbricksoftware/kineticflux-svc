import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, Organization } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module';
import { AlertsModule } from '../alerts/alerts.module';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service';
import { TokenWebhookConfig } from './entities/token-webhook-config.entity';
import { TokenSvcProvisioningService } from './services/token-svc-provisioning.service';
import { TokenSvcClientService } from './services/token-svc-client.service';
import { OrgKeyResolverService } from './services/org-key-resolver.service';
import { TopFlowsEnrichmentService } from './services/topFlowsEnrichment.service';
import { TokenWebhookSignatureGuard } from './guards/token-webhook-signature.guard';
import { TokenWebhookController } from './controllers/token-webhook.controller';
import { AdminTokenSvcController } from './controllers/admin-token-svc.controller';
import { OrgTokenSvcController } from './controllers/org-token-svc.controller';
import { PublicCatalogController } from './controllers/public-catalog.controller';

const ENTITIES = [TokenWebhookConfig];

@Module({
  imports: [AuthModule, AlertsModule, ConfigModule, TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read'), TypeOrmModule.forFeature([Organization], 'read'), TypeOrmModule.forFeature([FlowRun, Flow], 'read')],
  controllers: [TokenWebhookController, AdminTokenSvcController, OrgTokenSvcController, PublicCatalogController],
  providers: [KFEventEmitterV2, TokenSvcProvisioningService, TokenSvcClientService, OrgKeyResolverService, TokenWebhookSignatureGuard, TopFlowsEnrichmentService],
  exports: [TokenSvcProvisioningService, TokenSvcClientService, OrgKeyResolverService],
})
export class TokenSvcModule {}
