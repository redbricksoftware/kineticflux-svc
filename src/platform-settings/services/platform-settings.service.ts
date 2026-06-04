import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformSetting } from '@kineticflux/shared-dto';

@Injectable()
export class PlatformSettingsService {
  private readonly logger = new Logger(PlatformSettingsService.name);

  constructor(
    @InjectRepository(PlatformSetting)
    private readonly repo: Repository<PlatformSetting>,
    @InjectRepository(PlatformSetting, 'read')
    private readonly readRepo: Repository<PlatformSetting>,
  ) {}

  async get(key: string): Promise<string | null> {
    const row = await this.readRepo.findOne({ where: { key } });
    return row?.value ?? null;
  }

  async getInt(key: string, fallback: number): Promise<number> {
    const raw = await this.get(key);
    if (raw === null) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  }

  async set(key: string, value: string, updatedBy: string | null): Promise<void> {
    await this.repo.createQueryBuilder().insert().into(PlatformSetting).values({ key, value, updatedBy }).orUpdate(['value', 'updatedBy', 'updatedAt'], ['key']).execute();
    // Log the key NAME only — never the value (may be a secret / API key).
    // NestJS Logger's second arg is the context string, not structured metadata,
    // so embed the key name in the message string directly.
    this.logger.log(`platform_settings.${key} updated`);
  }

  async list(): Promise<PlatformSetting[]> {
    return this.readRepo.find({ order: { key: 'ASC' } });
  }
}
