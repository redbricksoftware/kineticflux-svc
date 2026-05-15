import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ProServiceQuote,
  ProServiceQuoteSettings,
  OrgProServiceConfig,
  ComponentIntegrationMinutes,
} from '@kineticflux/shared-dto';
import { ProServiceQuoteSettingsService } from './services/pro-service-quote-settings.service';
import { EstimateService } from './services/estimate.service';
import { StubProServiceLLMProvider } from './services/stub-pro-service-llm.provider';
import { PRO_SERVICE_LLM_PROVIDER } from './services/pro-service-llm-provider.interface';
import { QuoteTextService } from './services/quote-text.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes]),
    TypeOrmModule.forFeature(
      [ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes],
      'read',
    ),
  ],
  providers: [
    ProServiceQuoteSettingsService,
    EstimateService,
    StubProServiceLLMProvider,
    { provide: PRO_SERVICE_LLM_PROVIDER, useExisting: StubProServiceLLMProvider },
    QuoteTextService,
  ],
  controllers: [],
  exports: [],
})
export class ProServiceQuoteModule {}
