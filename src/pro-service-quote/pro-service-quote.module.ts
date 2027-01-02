import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion, Organization, RoleMembership, User } from '@kineticflux/shared-dto';
import { isProServiceQuotesEnabled } from '../shared/config/optionalServices.js';
import { AssistConfigModule } from '../assist-config/assist-config.module.js';
import { AssistModule } from '../assist/assist.module.js';
import { PlatformAdminGuard } from '../platform/guards/platformAdmin.guard.js';
import { ProServiceQuoteSettingsService } from './services/pro-service-quote-settings.service.js';
import { EstimateService } from './services/estimate.service.js';
import { StubProServiceLLMProvider } from './services/stub-pro-service-llm.provider.js';
import { AssistConfigProServiceLLMProvider } from './services/assist-config-pro-service-llm.provider.js';
import { PRO_SERVICE_LLM_PROVIDER } from './services/pro-service-llm-provider.interface.js';
import { QuoteTextService } from './services/quote-text.service.js';
import { ProServiceQuoteService } from './services/pro-service-quote.service.js';
import { WebhookService } from './services/webhook.service.js';
import { KFEventEmitterV2 } from '../shared/events/kfEventEmitterV2.service.js';
import { ProServiceQuoteController } from './controllers/pro-service-quote.controller.js';
import { ProServiceQuoteAdminController } from './controllers/pro-service-quote-admin.controller.js';

// svc-29-F5: RoleMembership must be in BOTH forFeature arms because
// PlatformAdminGuard (@InjectRepository(RoleMembership,'read')) is now
// used by ProServiceQuoteAdminController (see feedback_platform-admin-modules-need-rolemembership-entity).
const ENTITIES = [ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion, Organization, RoleMembership, User];

@Module({
  // SVC-ARCH-023: AssistModule supplies AssistUsageRecorder (it exports it), so
  // the quote draft meters through the SAME wire builder as the panel turn and
  // the popover rather than growing a second metering path. AssistModule does
  // not import ProServiceQuoteModule, so this edge introduces no cycle — the
  // same reasoning ComponentAssistModule already relies on.
  imports: [TypeOrmModule.forFeature(ENTITIES), TypeOrmModule.forFeature(ENTITIES, 'read'), AssistConfigModule, AssistModule],
  providers: [
    KFEventEmitterV2,
    PlatformAdminGuard,
    ProServiceQuoteSettingsService,
    EstimateService,
    StubProServiceLLMProvider,
    AssistConfigProServiceLLMProvider,
    { provide: PRO_SERVICE_LLM_PROVIDER, useExisting: AssistConfigProServiceLLMProvider },
    QuoteTextService,
    WebhookService,
    ProServiceQuoteService,
  ],
  controllers: [ProServiceQuoteController, ProServiceQuoteAdminController],
  exports: [ProServiceQuoteService],
})
export class ProServiceQuoteModule {
  constructor() {
    isProServiceQuotesEnabled(); // a typing error stops the start, not the first request
  }
}
