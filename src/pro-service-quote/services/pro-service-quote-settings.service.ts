import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ComponentIntegrationMinutes, OrgProServiceConfig, ProServiceQuoteSettings, UpdateOrgProServiceConfigDTO, UpdateProServiceQuoteSettingsDTO, UpsertComponentIntegrationMinutesDTO } from '@kineticflux/shared-dto';
import { encryptSecret } from '../utils/encrypt-secret.js';

const SINGLETON_ID = 'singleton' as const;

@Injectable()
export class ProServiceQuoteSettingsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ProServiceQuoteSettingsService.name);

  constructor(
    // svc-29-F2: write repos for save() only; read repos for all findOne/find reads.
    @InjectRepository(ProServiceQuoteSettings)
    private readonly settingsRepo: Repository<ProServiceQuoteSettings>,
    @InjectRepository(OrgProServiceConfig)
    private readonly orgConfigRepo: Repository<OrgProServiceConfig>,
    @InjectRepository(ComponentIntegrationMinutes)
    private readonly minutesRepo: Repository<ComponentIntegrationMinutes>,
    @InjectRepository(ProServiceQuoteSettings, 'read')
    private readonly settingsReadRepo: Repository<ProServiceQuoteSettings>,
    @InjectRepository(OrgProServiceConfig, 'read')
    private readonly orgConfigReadRepo: Repository<OrgProServiceConfig>,
    @InjectRepository(ComponentIntegrationMinutes, 'read')
    private readonly minutesReadRepo: Repository<ComponentIntegrationMinutes>,
  ) {}

  onApplicationBootstrap(): void {
    // Fail fast: updateSingleton() encrypts webhook secrets with this key.
    // A missing key would silently write null-encrypted values to the DB.
    if (!process.env.PRO_SERVICE_WEBHOOK_KEY) {
      this.logger.warn('PRO_SERVICE_WEBHOOK_KEY is not set — webhook secret encryption will fail at runtime');
    }
  }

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
    // svc-29-F2: pure read → read replica.
    return this.orgConfigReadRepo.findOne({ where: { organizationId } });
  }

  resolveRateBand(orgConfig: OrgProServiceConfig | null, settings: ProServiceQuoteSettings): { low: string | null; high: string | null } {
    return {
      low: orgConfig?.rateLowPerHour ?? settings.defaultRateLowPerHour,
      high: orgConfig?.rateHighPerHour ?? settings.defaultRateHighPerHour,
    };
  }

  async readMinutesMap(): Promise<Map<string, { low: number; high: number }>> {
    // svc-29-F2: pure read → read replica.
    const rows = await this.minutesReadRepo.find();
    return new Map(rows.map((r) => [r.componentName, { low: r.minutesLow, high: r.minutesHigh }]));
  }

  async updateSingleton(actorUserId: string, dto: UpdateProServiceQuoteSettingsDTO): Promise<ProServiceQuoteSettings> {
    const row = await this.readSingleton();
    if (dto.defaultRateLowPerHour !== undefined) row.defaultRateLowPerHour = dto.defaultRateLowPerHour;
    if (dto.defaultRateHighPerHour !== undefined) row.defaultRateHighPerHour = dto.defaultRateHighPerHour;
    if (dto.webhookUrl !== undefined) row.webhookUrl = dto.webhookUrl;
    if (dto.webhookSecret !== undefined) {
      row.webhookSecretEncrypted = dto.webhookSecret === null ? null : encryptSecret(dto.webhookSecret, process.env.PRO_SERVICE_WEBHOOK_KEY!);
    }
    row.updatedByUserId = actorUserId;
    return this.settingsRepo.save(row);
  }

  async upsertOrgConfig(orgId: string, dto: UpdateOrgProServiceConfigDTO): Promise<OrgProServiceConfig> {
    let row = await this.readOrgConfig(orgId);
    if (!row) row = this.orgConfigRepo.create({ organizationId: orgId });
    if (dto.rateLowPerHour !== undefined) row.rateLowPerHour = dto.rateLowPerHour;
    if (dto.rateHighPerHour !== undefined) row.rateHighPerHour = dto.rateHighPerHour;
    return this.orgConfigRepo.save(row);
  }

  async upsertComponentMinutes(componentName: string, actorUserId: string, dto: UpsertComponentIntegrationMinutesDTO): Promise<ComponentIntegrationMinutes> {
    let row = await this.minutesRepo.findOne({ where: { componentName } });
    if (!row) row = this.minutesRepo.create({ componentName });
    row.minutesLow = dto.minutesLow;
    row.minutesHigh = dto.minutesHigh;
    row.updatedByUserId = actorUserId;
    return this.minutesRepo.save(row);
  }

  async listComponentMinutes(): Promise<ComponentIntegrationMinutes[]> {
    // svc-29-F2: pure read → read replica.
    return this.minutesReadRepo.find({ order: { componentName: 'ASC' } });
  }
}
