import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Webhook ingress writes a `WebhookDelivery` audit row on every reject path,
 * including `NOT_FOUND` when the URL params don't resolve to a trigger. In
 * that case the org is unknown — the prior workaround was to insert a phantom
 * UUID `00000000-...000000`, which fails the FK to `organizations` and gets
 * silently swallowed by the service's try/catch, leaving no audit row.
 *
 * Drop the NOT NULL on `webhook_deliveries.organizationId` so the NOT_FOUND
 * row can be honestly recorded with a NULL org. The FK already permits NULL
 * (it's `ON DELETE NO ACTION`, not RESTRICT, and the column is FK-checked
 * only when set).
 */
export class MakeWebhookDeliveryOrgNullable1778100000006 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "organizationId" DROP NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "webhook_deliveries" SET "organizationId" = '00000000-0000-0000-0000-000000000000' WHERE "organizationId" IS NULL`);
    await queryRunner.query(`ALTER TABLE "webhook_deliveries" ALTER COLUMN "organizationId" SET NOT NULL`);
  }
}
