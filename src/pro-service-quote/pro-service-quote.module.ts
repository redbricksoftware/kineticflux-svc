import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ProServiceQuote,
  ProServiceQuoteSettings,
  OrgProServiceConfig,
  ComponentIntegrationMinutes,
  Flow,
  FlowVersion,
  Organization,
  User,
} from '@kineticflux/shared-dto';
import { AssistConfigModule } from '../assist-config/assist-config.module';
import { ProServiceQuoteSettingsService } from './services/pro-service-quote-settings.service';
import { EstimateService } from './services/estimate.service';
import { StubProServiceLLMProvider } from './services/stub-pro-service-llm.provider';
import { AssistConfigProServiceLLMProvider } from './services/assist-config-pro-service-llm.provider';
import { PRO_SERVICE_LLM_PROVIDER } from './services/pro-service-llm-provider.interface';
import { QuoteTextService } from './services/quote-text.service';
import { ProServiceQuoteService } from './services/pro-service-quote.service';
import { WebhookService } from './services/webhook.service';
import { ProServiceQuoteController } from './controllers/pro-service-quote.controller';
import { ProServiceQuoteAdminController } from './controllers/pro-service-quote-admin.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion, Organization, User]),
    TypeOrmModule.forFeature(
      [ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion, Organization, User],
      'read',
    ),
    AssistConfigModule,
  ],
  providers: [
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
