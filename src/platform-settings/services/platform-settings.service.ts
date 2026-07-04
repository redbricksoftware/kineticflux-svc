import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformSetting } from '@kineticflux/shared-dto';
import { isSensitiveKey, looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';

/**
 * SVC-SEC-006: sentinel substituted for a secret-designated setting's value in
 * the admin-facing list projection so a stored API key / secret is not echoed
 * back to every PLATFORM_ADMIN caller of GET /admin/platform-settings.
 */
const PLATFORM_SETTING_MASKED_VALUE = '[hidden]';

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
    const rows = await this.readRepo.find({ order: { key: 'ASC' } });
    // SVC-SEC-006: mask secret-designated setting values before returning them.
    // A platform setting value may be an API key / secret — set() warns of
    // exactly this. There is no per-row secret flag on the entity, so secrets
    // are detected structurally: mask when the key semantically names a
    // credential (isSensitiveKey) OR the stored value is secret-shaped
    // (looksLikeSecret). Non-secret values (feature flags, retention ints) pass
    // through untouched. The read/write path is unchanged — get()/getInt()
    // still return the real value to internal consumers; only this admin-facing
    // list projection is masked.
    return rows.map((row) => (isSensitiveKey(row.key) || looksLikeSecret(row.value) ? { ...row, value: PLATFORM_SETTING_MASKED_VALUE } : row));
  }
}
