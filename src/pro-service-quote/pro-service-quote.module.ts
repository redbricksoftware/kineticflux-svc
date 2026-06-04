import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion, Organization, User } from '@kineticflux/shared-dto';
import { AssistConfigModule } from '../assist-config/assist-config.module.js';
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

@Module({
  imports: [
    TypeOrmModule.forFeature([ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion, Organization, User]),
    TypeOrmModule.forFeature([ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion, Organization, User], 'read'),
    AssistConfigModule,
  ],
  providers: [
    KFEventEmitterV2,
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
export class ProServiceQuoteModule {}
