import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformSetting, SCHEMA_VALIDATE_TIMEOUT_MS_SETTING_KEY } from '@kineticflux/shared-dto';
import { type AuditActor, auditActorFields } from '../../auth/helpers/auditActor.js';
import { KFEventEmitterV2 } from '../../shared/events/kfEventEmitterV2.service.js';
import { isSensitiveKey, looksLikeSecret } from '../../assist/tools/mutation/secret-pattern-detector.js';

/**
 * SVC-SEC-006: sentinel substituted for a secret-designated setting's value in
 * the admin-facing list projection so a stored API key / secret is not echoed
 * back to every PLATFORM_ADMIN caller of GET /admin/platform-settings.
 */
const PLATFORM_SETTING_MASKED_VALUE = '[hidden]';

/**
 * The settings that hold a whole number, and the least each can be. `Number('')` is 0,
 * and with 0 days of retention the payloads of all organizations are deleted for good.
 */
const LEAST_NUMBER: ReadonlyMap<string, number> = new Map([
  ['vertex_payload_retention_days', 1],
  [SCHEMA_VALIDATE_TIMEOUT_MS_SETTING_KEY, 1],
  // Read by the trigger of AddComputeLossAllowance. With 0 every loss is charged.
  ['compute_loss_allowance_minutes', 0],
]);

/** The whole number in `raw`, or null if there is none or the setting cannot be that low. */
function wholeNumber(key: string, raw: string): number | null {
  const n = raw.trim() === '' ? NaN : Math.trunc(Number(raw));
  return Number.isFinite(n) && n >= (LEAST_NUMBER.get(key) ?? -Infinity) ? n : null;
}

const shown = (key: string, value: string): string => (isSensitiveKey(key) || looksLikeSecret(value) ? PLATFORM_SETTING_MASKED_VALUE : value);

@Injectable()
export class PlatformSettingsService {
  private readonly logger = new Logger(PlatformSettingsService.name);

  constructor(
    @InjectRepository(PlatformSetting)
    private readonly repo: Repository<PlatformSetting>,
    @InjectRepository(PlatformSetting, 'read')
    private readonly readRepo: Repository<PlatformSetting>,
    private readonly events: KFEventEmitterV2,
  ) {}

  async get(key: string): Promise<string | null> {
    const row = await this.readRepo.findOne({ where: { key } });
    return row?.value ?? null;
  }

  async getInt(key: string, fallback: number): Promise<number> {
    const raw = await this.get(key);
    return raw === null ? fallback : (wholeNumber(key, raw) ?? fallback);
  }

  async set(key: string, value: string, actor?: AuditActor): Promise<void> {
    const least = LEAST_NUMBER.get(key);
    // The route does not validate its body, so `value` can be anything.
    if (least !== undefined && (!['string', 'number'].includes(typeof value) || !/^\s*\d{1,9}\s*$/.test(String(value)) || wholeNumber(key, String(value)) === null)) {
      throw new BadRequestException(`${key} must be a whole number of at least ${least}.`);
    }
    const before = await this.repo.findOne({ where: { key } });
    await this.repo
      .createQueryBuilder()
      .insert()
      .into(PlatformSetting)
      .values({ key, value, updatedBy: actor?.userId ?? null })
      .orUpdate(['value', 'updatedBy', 'updatedAt'], ['key'])
      .execute();
    // Log the key NAME only — never the value (may be a secret / API key).
    // NestJS Logger's second arg is the context string, not structured metadata,
    // so embed the key name in the message string directly.
    this.logger.log(`platform_settings.${key} updated`);
    this.events.emit('platform_setting.updated', { key, oldValue: before && shown(key, before.value), newValue: shown(key, value), ...auditActorFields(actor) });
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
    return rows.map((row) => ({ ...row, value: shown(row.key, row.value) }));
  }
}
