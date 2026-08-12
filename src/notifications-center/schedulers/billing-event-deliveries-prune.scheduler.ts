import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RedisLeaderLockService } from '../../shared/redisLeaderLock.js';
import { BILLING_EVENT_DEDUPE_WINDOW_HOURS } from '../services/notification.service.js';

/**
 * Scheduled prune for the `billing_event_deliveries` claim table (roulette
 * 2026-08-12-notification-1-4).
 *
 * SVC-BUG-111 gave every (event, recipient) delivery a claim row, but nothing
 * ever deletes one: the table grows monotonically at one row per recipient per
 * billing alert per org, forever, even though `claimBillingEventDelivery` stops
 * consulting a row the moment it ages past the dedupe window. The migration that
 * created the table already built `idx_billing_event_delivery_claimed_at` for
 * "a future retention prune" — this is that prune, and it is the index's only
 * reader.
 *
 * RETENTION IS A CORRECTNESS BOUND, NOT A DISK-SPACE KNOB. Deleting a claim
 * younger than `BILLING_EVENT_DEDUPE_WINDOW_HOURS` un-suppresses the duplicate
 * it exists to suppress: the next token-svc retry finds no conflicting row,
 * wins a fresh claim, and re-notifies + re-emails a recipient who was already
 * told. `retentionHours` is therefore FLOORED at the dedupe window rather than
 * trusted from the environment, and the default triples it so that clock skew,
 * a slow retry storm, or a fat-fingered override cannot quietly narrow the
 * guarantee. The extra days also keep `deliveryCount` — the duplicate-pressure
 * signal the claim row carries for ops — readable for a while after the fact.
 *
 * Default retention: 72 hours. Override via
 * `BILLING_EVENT_DELIVERIES_RETENTION_HOURS` (values below the dedupe window
 * are clamped up, with a warning).
 *
 * Default schedule: hourly at :20 — deliberately off the top of the hour, where
 * `SlackProcessedEventsPruneScheduler` already runs. Override via
 * `BILLING_EVENT_DELIVERIES_PRUNE_CRON`.
 *
 * PATTERN-LEADERLOCK: runs on exactly ONE svc replica per tick. Without the
 * lock every replica issues the same DELETE on every fire — pure churn on a
 * table whose whole job is to serialize concurrent writers.
 *
 * Fail-skip contract: if Redis is unreachable OR another replica holds the
 * lock, this tick is silently skipped and the next one re-races. Never proceed
 * with the DELETE without confirming lock acquisition.
 */

const DEFAULT_CRON = '20 * * * *';
const DEFAULT_RETENTION_HOURS = 72;
const LOCK_KEY = 'cron:billing-event-deliveries-prune';
const LOCK_TTL_MS = 10 * 60 * 1000; // 10 minutes — ample for a bulk DELETE

/**
 * The prune spans every org by design: it is platform retention maintenance
 * keyed on age alone, so it carries the org-filter guard's explicit opt-out
 * marker (`missing-org-filter.guard.ts`) rather than a tenant predicate it has
 * no business inventing.
 */
const PRUNE_SQL = `
  /* @cross-org: platform retention prune of the billing-event delivery claim table */
  DELETE FROM "billing_event_deliveries"
  WHERE "claimedAt" < now() - $1::interval
`;

@Injectable()
export class BillingEventDeliveriesPruneScheduler {
  private readonly logger = new Logger(BillingEventDeliveriesPruneScheduler.name);

  private readonly retentionHours: number;

  constructor(
    @InjectDataSource() private readonly ds: DataSource,
    private readonly leaderLock: RedisLeaderLockService,
  ) {
    const parsed = Number(process.env['BILLING_EVENT_DELIVERIES_RETENTION_HOURS']);
    const configured = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_RETENTION_HOURS;
    if (configured < BILLING_EVENT_DEDUPE_WINDOW_HOURS) {
      this.logger.warn(`billing-event-deliveries prune: configured retention ${configured}h is shorter than the ${BILLING_EVENT_DEDUPE_WINDOW_HOURS}h dedupe window — clamping to the window so pruning cannot re-open a suppressed duplicate`);
    }
    this.retentionHours = Math.max(configured, BILLING_EVENT_DEDUPE_WINDOW_HOURS);
  }

  @Cron(process.env['BILLING_EVENT_DELIVERIES_PRUNE_CRON'] ?? DEFAULT_CRON, {
    name: 'billing-event-deliveries-prune',
  })
  async run(): Promise<void> {
    // PATTERN-LEADERLOCK: acquire before any destructive work. A rejection
    // (Redis down) counts as "did not win" — never as "proceed anyway".
    const won = await this.leaderLock.acquire(LOCK_KEY, LOCK_TTL_MS).catch(() => false);
    if (!won) {
      this.logger.debug('billing-event-deliveries prune: did not acquire leader lock — skipping tick');
      return;
    }

    try {
      const result = await this.ds.query<unknown[] | { rowCount?: number }>(PRUNE_SQL, [`${this.retentionHours} hours`]);

      // DataSource.query returns an array for SELECT; for DELETE the pg driver
      // reports the count on the result object.
      const deleted = Array.isArray(result) ? result.length : (result.rowCount ?? 0);
      this.logger.log(`billing-event-deliveries prune: deleted ${deleted} claim rows older than ${this.retentionHours}h`);
    } catch (err) {
      this.logger.error(`billing-event-deliveries prune failed: ${(err as Error).message}`, (err as Error).stack);
    } finally {
      await this.leaderLock.release(LOCK_KEY);
    }
  }
}
