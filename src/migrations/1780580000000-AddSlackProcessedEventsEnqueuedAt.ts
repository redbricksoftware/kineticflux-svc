import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * roulette 2026-08-12-slackeventst-1-4: give the Slack dedup claim a completion
 * state so a retry can tell "already ran" from "still in flight".
 *
 * `slack_processed_events` recorded only that a delivery had been CLAIMED. A
 * retry that lost the claim was answered 200 — even while the claim's owner was
 * still inside `enqueue()`. If that enqueue then failed, the owner released the
 * claim and 500'd, but Slack had already accepted the retry's 200 and scheduled
 * nothing further: no run, no retry, message lost. See `claimSlackEvent` in
 * `slack-events-trigger.controller.ts` for the full sequence.
 *
 * `enqueuedAt` is stamped only once the run exists, so the losing delivery
 * answers 200 for a confirmed claim and a retryable 503 for an unconfirmed one.
 *
 * Existing rows are backfilled to `processedAt`, i.e. read as CONFIRMED. Under
 * the pre-migration semantics a surviving row meant "processed" (a failed
 * enqueue deleted its row), so this preserves exactly the old answer for rows
 * written before the deploy instead of 503-ing their retries.
 */
export class AddSlackProcessedEventsEnqueuedAt1780580000000 implements MigrationInterface {
  name = 'AddSlackProcessedEventsEnqueuedAt1780580000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "slack_processed_events" ADD COLUMN IF NOT EXISTS "enqueuedAt" TIMESTAMPTZ`);
    await queryRunner.query(`UPDATE "slack_processed_events" SET "enqueuedAt" = "processedAt" WHERE "enqueuedAt" IS NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "slack_processed_events" DROP COLUMN IF EXISTS "enqueuedAt"`);
  }
}
