import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ProServiceQuote,
  ProServiceQuoteSettings,
  OrgProServiceConfig,
  ComponentIntegrationMinutes,
  Flow,
  FlowVersion,
} from '@kineticflux/shared-dto';
import { ProServiceQuoteSettingsService } from './services/pro-service-quote-settings.service';
import { EstimateService } from './services/estimate.service';
import { StubProServiceLLMProvider } from './services/stub-pro-service-llm.provider';
import { PRO_SERVICE_LLM_PROVIDER } from './services/pro-service-llm-provider.interface';
import { QuoteTextService } from './services/quote-text.service';
import { ProServiceQuoteService } from './services/pro-service-quote.service';
import { ProServiceQuoteController } from './controllers/pro-service-quote.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion]),
    TypeOrmModule.forFeature(
      [ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes, Flow, FlowVersion],
      'read',
    ),
  ],
  providers: [
    ProServiceQuoteSettingsService,
    EstimateService,
    StubProServiceLLMProvider,
    { provide: PRO_SERVICE_LLM_PROVIDER, useExisting: StubProServiceLLMProvider },
    QuoteTextService,
    ProServiceQuoteService,
  ],
  controllers: [ProServiceQuoteController],
  exports: [ProServiceQuoteService],
})
export class ProServiceQuoteModule {}
