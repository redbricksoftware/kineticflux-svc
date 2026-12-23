import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Redis } from 'ioredis';
import { FlowRunVertexResultService } from './flowRunVertexResult.service.js';
import { PlatformSettingsService } from '../../platform-settings/services/platform-settings.service.js';

const PURGE_LOCK_KEY = 'kf:cron:vertex-payload-purge';
const PURGE_LOCK_TTL_S = 3600;
const DEFAULT_RETENTION_DAYS = 30;

/** How long the content of a run is kept, in days. */
export async function vertexPayloadRetentionDays(settings: PlatformSettingsService): Promise<number> {
  const days = await settings.getInt('vertex_payload_retention_days', DEFAULT_RETENTION_DAYS);
  return Math.min(730, Math.max(1, days));
}

export const VERTEX_PAYLOAD_PURGE_REDIS_TOKEN = 'VERTEX_PAYLOAD_PURGE_REDIS';

/**
 * Daily cron that NULLs inputPayload / outputPayload on vertex-result rows
 * older than the configured retention threshold. Rows are never deleted —
 * only the payload TOAST data is released. Coexists with
 * FlowRunVertexResultPruneSchedule which deletes entire rows at 90 days.
 *
 * Retention threshold is read from platform_settings key
 * `vertex_payload_retention_days`, defaulting to 30. Clamped to [1, 730].
 *
 * Multi-pod safe via a Redis SETNX lock — only one svc replica runs the
 * UPDATE per day.
 */
@Injectable()
export class VertexPayloadPurgeSchedule {
  private readonly logger = new Logger(VertexPayloadPurgeSchedule.name);

  constructor(
    private readonly svc: FlowRunVertexResultService,
    private readonly settings: PlatformSettingsService,
    @Inject(VERTEX_PAYLOAD_PURGE_REDIS_TOKEN) private readonly redis: Redis,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'vertex-payload-purge' })
  async run(): Promise<void> {
    await this.runOnce();
  }

  /** Pulled out so tests and admin triggers can call without waiting for cron. */
  async runOnce(): Promise<{ acquired: boolean; purged: number }> {
    const acquired = await this.acquireLock();
    if (!acquired) {
      this.logger.log('payload purge skipped — another pod holds the lock');
      return { acquired: false, purged: 0 };
    }
    try {
      const days = await vertexPayloadRetentionDays(this.settings);
      const purged = await this.svc.purgePayloadsOlderThanDays(days);
      this.logger.log(`purged payloads from ${purged} vertex-result rows older than ${days} days`);
      return { acquired: true, purged };
    } catch (err) {
      this.logger.error(`payload purge failed: ${(err as Error).message}`);
      return { acquired: true, purged: 0 };
    }
  }

  private async acquireLock(): Promise<boolean> {
    // SET key value NX EX ttl returns 'OK' on success, null if the key exists.
    const result = await this.redis.set(PURGE_LOCK_KEY, String(Date.now()), 'EX', PURGE_LOCK_TTL_S, 'NX');
    return result === 'OK';
  }
}
