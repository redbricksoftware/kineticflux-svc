import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What the delivery log says of a verified event that starts no run, as the author of the trigger
 * selected other types (D56). Removing a value of an enum is not possible in Postgres: no down.
 */
export class AddEventNotSelectedWebhookDeliveryResult1781410000000 implements MigrationInterface {
  name = 'AddEventNotSelectedWebhookDeliveryResult1781410000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."webhook_deliveries_result_enum" ADD VALUE IF NOT EXISTS 'EVENT_NOT_SELECTED'`);
  }

  public async down(): Promise<void> {}
}
