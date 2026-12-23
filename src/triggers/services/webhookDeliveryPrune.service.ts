import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { WebhookDelivery } from '@kineticflux/shared-dto';
import { Repository } from 'typeorm';
import { TERMINAL_STATUSES } from '../../runs/services/runTerminalWaiter.service.js';
import { requirePosIntEnv } from '../../shared/config/requirePosIntEnv.js';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { WEBHOOK_DEDUP_WINDOW_MS } from './webhookReplay.constants.js';

const DAY_MS = 86_400_000;
/** At least 7: the list of failed outgoing webhooks for platform staff looks that far back. */
export const WEBHOOK_DELIVERY_RETENTION_DAYS = requirePosIntEnv('WEBHOOK_DELIVERY_RETENTION_DAYS', process.env['WEBHOOK_DELIVERY_RETENTION_DAYS'], 90, 7, 730);

const LOCK = 'webhook-deliveries:prune-leader';
const LOCK_TTL_MS = 10 * 60_000;
const BATCH = 5_000;
/** What is left after these is for the next day. */
const MOST_BATCHES = 2_000;

/**
 * Deletes the rows of `webhook_deliveries`, incoming and outgoing, that are past their time (svc-1001-04, D104).
 *
 * An accepted row also keeps the same body from starting a second run, for WEBHOOK_DEDUP_WINDOW_MS, and the
 * same event of a vendor, for as long as the row is there: vendors send one again for some days at the most.
 * A row whose run is still going, such as one that waits for an approval, stays until the run has ended.
 */
@Injectable()
export class WebhookDeliveryPruneService {
  private readonly logger = new Logger(WebhookDeliveryPruneService.name);

  constructor(
    // The primary: what a lagging replica shows as old can have been claimed again.
    @InjectRepository(WebhookDelivery) private readonly repo: Repository<WebhookDelivery>,
    private readonly leaderLock: RedisLeaderLockService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_4AM, { name: 'webhook-delivery-prune' })
  async pruneCron(): Promise<void> {
    try {
      // Not released at the end, so that a server whose clock is behind does not start again.
      if (await this.leaderLock.acquire(LOCK, LOCK_TTL_MS)) await this.prune();
    } catch (err) {
      this.logger.error(`webhook_deliveries could not be pruned: ${err instanceof Error ? err.message : 'unknown'}`);
    }
  }

  async prune(retentionDays = WEBHOOK_DELIVERY_RETENTION_DAYS, batch = BATCH): Promise<number> {
    const before = new Date(Date.now() - Math.max(retentionDays * DAY_MS, WEBHOOK_DEDUP_WINDOW_MS));
    let deleted = 0;
    for (let i = 0; i < MOST_BATCHES; i++) {
      // The time is asked again outside: a claim can renew a row between the choice and the deletion.
      const [, count] = await this.repo.query<[unknown[], number]>(
        `/* @cross-org: retention of all organizations */
         DELETE FROM "webhook_deliveries"
          WHERE "receivedAt" < $1
            AND "webhookDeliveryId" IN (
              SELECT d."webhookDeliveryId" FROM "webhook_deliveries" d
               WHERE d."receivedAt" < $1
                 AND NOT EXISTS (SELECT 1 FROM "flow_runs" r WHERE r."flowRunId" = d."flowRunId" AND NOT (r.status::text = ANY($2)))
               ORDER BY d."receivedAt"
               LIMIT $3)`,
        [before, [...TERMINAL_STATUSES], batch],
      );
      deleted += count;
      // Not at the first batch that is not full: some of its rows can have been renewed.
      if (count === 0) break;
      if (!(await this.leaderLock.acquireOrRenew(LOCK, LOCK_TTL_MS))) break;
    }
    this.logger.log(`webhook_deliveries: ${deleted} rows from before ${before.toISOString()} deleted`);
    return deleted;
  }
}
