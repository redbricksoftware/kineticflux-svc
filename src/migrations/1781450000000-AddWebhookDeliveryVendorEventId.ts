import type { MigrationInterface, QueryRunner } from 'typeorm';
import type { RepeatableMigration } from '../db/runMigrations.js';

const TABLE = '"webhook_deliveries"';
export const VENDOR_EVENT_INDEX = 'UQ_webhook_deliveries_trigger_vendorEvent_accepted';

/**
 * The id that the vendor gave an event, so that sending it again days later starts no second run (svc-1007-01).
 * As with the hash of the body, only an accepted row holds it: an event that was refused, or that no run could
 * be made of, can still come again.
 *
 * An older svc, which does not know the column, can run beside this one. Without a transaction for the index:
 * deliveries keep coming.
 */
export class AddWebhookDeliveryVendorEventId1781450000000 implements MigrationInterface, RepeatableMigration {
  name = 'AddWebhookDeliveryVendorEventId1781450000000';
  transaction = false;
  repeatable = { rebuilds: new RegExp(`^${VENDOR_EVENT_INDEX}$`) };

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS "vendorEventId" character varying(128)`);
    const [state] = (await queryRunner.query(`SELECT indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass($1)`, [`"${VENDOR_EVENT_INDEX}"`])) as Array<{ valid: boolean }>;
    if (state?.valid === false) await queryRunner.query(`DROP INDEX CONCURRENTLY "${VENDOR_EVENT_INDEX}"`);
    await queryRunner.query(`CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "${VENDOR_EVENT_INDEX}" ON ${TABLE} ("triggerId", "vendorEventId") WHERE result = 'ACCEPTED' AND "triggerId" IS NOT NULL AND "vendorEventId" IS NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "${VENDOR_EVENT_INDEX}"`);
    await queryRunner.query(`ALTER TABLE ${TABLE} DROP COLUMN "vendorEventId"`);
  }
}
