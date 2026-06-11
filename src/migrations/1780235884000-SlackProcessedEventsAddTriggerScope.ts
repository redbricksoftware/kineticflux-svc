import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * svc-15-F2: Scope the slack_processed_events dedup key to (triggerId, eventId)
 * instead of a global eventId PRIMARY KEY.
 *
 * A single Slack workspace wired to multiple KF chat triggers receives the same
 * Slack event_id on every trigger endpoint.  The old global-eventId PK means
 * the first trigger to insert blocks every other trigger from ever processing
 * the same event — silently dropping deliveries on all-but-one trigger.
 *
 * The new composite PRIMARY KEY ("triggerId", "eventId") lets each trigger
 * independently dedup its own deliveries without interfering with sibling triggers.
 *
 * Upgrade path: drop the existing single-column PK + column, add triggerId column
 * (NOT NULL — existing rows are dropped; the table is a soft dedup cache with a
 * short retention window so row loss is acceptable), rebuild with composite PK.
 */
export class SlackProcessedEventsAddTriggerScope1780235884000 implements MigrationInterface {
  name = 'SlackProcessedEventsAddTriggerScope1780235884000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Drop the old single-column PK table and recreate with a composite PK.
    // The table is a dedup cache; dropping rows is safe (a retry will re-insert
    // them, and any legitimate duplicate is simply re-processed once on upgrade).
    await queryRunner.query(`DROP TABLE IF EXISTS "slack_processed_events"`);
    await queryRunner.query(`
      CREATE TABLE "slack_processed_events" (
        "triggerId"    uuid        NOT NULL,
        "eventId"      text        NOT NULL,
        "processedAt"  TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY ("triggerId", "eventId")
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "slack_processed_events"`);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "slack_processed_events" (
        "eventId"      text        PRIMARY KEY,
        "processedAt"  TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
  }
}
