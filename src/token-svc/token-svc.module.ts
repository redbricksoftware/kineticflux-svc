import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Flow, FlowRun, Organization } from '@kineticflux/shared-dto';
import { AuthModule } from '../auth/auth.module.js';
import { AlertsModule } from '../alerts/alerts.module.js';
import { NotificationsCenterModule } from '../notifications-center/notifications-center.module.js';
import { SecretRefsModule } from '../secretRefs/secretRefs.module.js';
import { TokenUseModule } from '../token-use/tokenUse.module.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { CreditLimitState } from './entities/creditLimitState.entity.js';
import { TokenWebhookConfig } from './entities/token-webhook-config.entity.js';
import { UnsentUsage } from './entities/unsent-usage.entity.js';
import { TokenSvcProvisioningService } from './services/token-svc-provisioning.service.js';
import { TokenSvcProvisioningScheduler } from './services/token-svc-provisioning.scheduler.js';
import { TokenSvcClientService } from './services/token-svc-client.service.js';
import { OrgKeyResolverService } from './services/org-key-resolver.service.js';
import { TopFlowsEnrichmentService } from './services/topFlowsEnrichment.service.js';
import { CreditEstimateService } from './services/credit-estimate.service.js';
import { CreditLimitStateService } from './services/creditLimitState.service.js';
import { UsageMetersService } from './services/usageMeters.service.js';
import { UsageOutboxService } from './services/usageOutbox.service.js';
import { TokenWebhookSignatureGuard } from './guards/token-webhook-signature.guard.js';
import { TokenWebhookController } from './controllers/token-webhook.controller.js';
import { AdminTokenSvcController } from './controllers/admin-token-svc.controller.js';
import { OrgTokenSvcController } from './controllers/org-token-svc.controller.js';
import { PublicCatalogController } from './controllers/public-catalog.controller.js';
import { PublicTokenSvcController } from './controllers/public-token-svc.controller.js';

const ENTITIES = [TokenWebhookConfig];

@Module({
  imports: [
    AuthModule,
    AlertsModule,
    NotificationsCenterModule,
    SecretRefsModule,
    ConfigModule,
    TokenUseModule,
    TypeOrmModule.forFeature([...ENTITIES, UnsentUsage, CreditLimitState]),
    TypeOrmModule.forFeature(ENTITIES, 'read'),
    TypeOrmModule.forFeature([Organization], 'read'),
    TypeOrmModule.forFeature([FlowRun, Flow], 'read'),
  ],
  controllers: [TokenWebhookController, AdminTokenSvcController, OrgTokenSvcController, PublicCatalogController, PublicTokenSvcController],
  providers: [
    KFEventEmitterV2,
    TokenSvcProvisioningService,
    TokenSvcProvisioningScheduler,
    TokenSvcClientService,
    UsageOutboxService,
    UsageMetersService,
    CreditLimitStateService,
    OrgKeyResolverService,
    TokenWebhookSignatureGuard,
    TopFlowsEnrichmentService,
    CreditEstimateService,
  ],
  exports: [TokenSvcProvisioningService, TokenSvcClientService, UsageOutboxService, UsageMetersService, CreditLimitStateService, OrgKeyResolverService],
})
export class TokenSvcModule {}
