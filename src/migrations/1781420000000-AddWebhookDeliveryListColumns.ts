import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { RepeatableMigration } from '../db/runMigrations.js';

const TABLE = '"webhook_deliveries"';
const INDEX = 'IX_webhook_deliveries_trigger_verified';

/**
 * For the list of deliveries that the author of a flow sees (svc-999-01): what the event was, and
 * whether the sender proved who it is. A stranger who knows the address can add any number of rows,
 * so the list reads through an index that has only the others.
 *
 * An older svc, which does not know the columns, can run beside this one. Its rows count as unverified,
 * but for the accepted ones that this finds. Without a transaction for the index: deliveries keep coming.
 */
export class AddWebhookDeliveryListColumns1781420000000 implements MigrationInterface, RepeatableMigration {
  name = 'AddWebhookDeliveryListColumns1781420000000';
  transaction = false;
  repeatable = { rebuilds: new RegExp(`^${INDEX}$`) };

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS "verified" boolean NOT NULL DEFAULT false, ADD COLUMN IF NOT EXISTS "eventType" character varying(100)`);
    await queryRunner.query(`UPDATE ${TABLE} SET "verified" = true WHERE result = 'ACCEPTED' AND NOT "verified"`);
    const [state] = (await queryRunner.query(`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)`, [`"${INDEX}"`])) as Array<{ valid: boolean }>;
    if (state?.valid === false) await queryRunner.query(`DROP INDEX CONCURRENTLY "${INDEX}"`);
    await queryRunner.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${INDEX}" ON ${TABLE} ("triggerId", "receivedAt", "webhookDeliveryId") WHERE "verified"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "${INDEX}"`);
    await queryRunner.query(`ALTER TABLE ${TABLE} DROP COLUMN "eventType", DROP COLUMN "verified"`);
  }
}
