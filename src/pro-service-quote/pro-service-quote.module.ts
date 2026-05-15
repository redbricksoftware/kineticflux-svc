import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  ProServiceQuote,
  ProServiceQuoteSettings,
  OrgProServiceConfig,
  ComponentIntegrationMinutes,
} from '@kineticflux/shared-dto';

@Module({
  imports: [
    TypeOrmModule.forFeature([ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes]),
    TypeOrmModule.forFeature(
      [ProServiceQuote, ProServiceQuoteSettings, OrgProServiceConfig, ComponentIntegrationMinutes],
      'read',
    ),
  ],
  providers: [],
  controllers: [],
  exports: [],
})
export class ProServiceQuoteModule {}
