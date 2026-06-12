import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * svc-20-F3 follow-through: remove the legacy plaintext webhook-secret columns
 * from `token_webhook_configs`.
 *
 * Migration 1780235887000 made these columns nullable and added the vault-backed
 * `alertWebhookSecretRefId` / `billingWebhookSecretRefId` columns.  Pre-launch
 * the DB is resettable; there are no real rows containing plaintext secrets,
 * so the legacy read-fallback is dead weight and a standing readable-plaintext
 * secret surface.  This migration removes it.
 *
 * up()  : DROP COLUMN the two plaintext columns.
 * down(): re-add them nullable (NOT NOT NULL) so a pre-launch revert is clean.
 *         Does NOT restore prior `NOT NULL` constraints because the column data
 *         is gone and new rows never wrote to them.
 */
export class DropTokenWebhookPlaintextSecrets1780235888000 implements MigrationInterface {
  name = 'DropTokenWebhookPlaintextSecrets1780235888000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE "token_webhook_configs"
        DROP COLUMN IF EXISTS "alertWebhookSecret",
        DROP COLUMN IF EXISTS "billingWebhookSecret"
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Re-add as nullable — pre-launch only, data is not recoverable.
    await queryRunner.query(`
      ALTER TABLE "token_webhook_configs"
        ADD COLUMN IF NOT EXISTS "alertWebhookSecret" text,
        ADD COLUMN IF NOT EXISTS "billingWebhookSecret" text
    `);
  }
}
