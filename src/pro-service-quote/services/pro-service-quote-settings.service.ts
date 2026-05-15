import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ProServiceQuoteSettings,
  OrgProServiceConfig,
  ComponentIntegrationMinutes,
} from '@kineticflux/shared-dto';

const SINGLETON_ID: 'singleton' = 'singleton';

@Injectable()
export class ProServiceQuoteSettingsService {
  constructor(
    @InjectRepository(ProServiceQuoteSettings)
    private readonly settingsRepo: Repository<ProServiceQuoteSettings>,
    @InjectRepository(OrgProServiceConfig)
    private readonly orgConfigRepo: Repository<OrgProServiceConfig>,
    @InjectRepository(ComponentIntegrationMinutes)
    private readonly minutesRepo: Repository<ComponentIntegrationMinutes>,
  ) {}

  async readSingleton(): Promise<ProServiceQuoteSettings> {
    const row = await this.settingsRepo.findOne({ where: { id: SINGLETON_ID } });
    if (!row) {
      // Migration seeds it; this is a backstop for fresh dev DBs.
      const created = this.settingsRepo.create({ id: SINGLETON_ID });
      return await this.settingsRepo.save(created);
    }
    return row;
  }

  async readOrgConfig(organizationId: string): Promise<OrgProServiceConfig | null> {
    return this.orgConfigRepo.findOne({ where: { organizationId } });
  }

  resolveRateBand(
    orgConfig: OrgProServiceConfig | null,
    settings: ProServiceQuoteSettings,
  ): { low: string | null; high: string | null } {
    return {
      low: orgConfig?.rateLowPerHour ?? settings.defaultRateLowPerHour,
      high: orgConfig?.rateHighPerHour ?? settings.defaultRateHighPerHour,
    };
  }

  async readMinutesMap(): Promise<Map<string, { low: number; high: number }>> {
    const rows = await this.minutesRepo.find();
    return new Map(rows.map((r) => [r.componentName, { low: r.minutesLow, high: r.minutesHigh }]));
  }
}
