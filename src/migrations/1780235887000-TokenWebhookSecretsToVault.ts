import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * svc-20-F3: Route inbound token-svc webhook signing secrets through the
 * Vault / SecretRef path so they are no longer stored as plaintext `text`
 * columns in the app database.
 *
 * Strategy (forwards-compatible, resettable pre-launch DB):
 *   - Add nullable `alertWebhookSecretRefId` / `billingWebhookSecretRefId` UUID
 *     columns that FK into `secret_refs`.
 *   - New rows written by TokenSvcProvisioningService will populate ONLY the
 *     secretRefId columns (vault-backed); the legacy plaintext columns are left
 *     as nullable for backward-compat with any in-flight rows.
 *   - The guard resolves the secret via SecretRefService when a secretRefId is
 *     present; it falls back to the legacy plaintext column for rows that
 *     predate this migration.
 *
 * The legacy plaintext columns (`alertWebhookSecret`, `billingWebhookSecret`)
 * are NOT dropped in this migration — they remain for the row-level fallback
 * path and will be dropped in a follow-up once all existing rows have been
 * migrated.  However, new writes stop populating them immediately after this
 * migration ships.
 */
export class TokenWebhookSecretsToVault1780235887000 implements MigrationInterface {
  name = 'TokenWebhookSecretsToVault1780235887000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Add vault-backed secret reference columns (nullable — existing rows keep
    // the legacy plaintext columns until a data migration is run).
    await queryRunner.query(`
      ALTER TABLE "token_webhook_configs"
        ADD COLUMN IF NOT EXISTS "alertWebhookSecretRefId" uuid,
        ADD COLUMN IF NOT EXISTS "billingWebhookSecretRefId" uuid
    `);

    // Make the legacy plaintext columns nullable so the provisioning service
    // can write vault-backed rows without supplying a plaintext value.
    await queryRunner.query(`
      ALTER TABLE "token_webhook_configs"
        ALTER COLUMN "alertWebhookSecret" DROP NOT NULL,
        ALTER COLUMN "billingWebhookSecret" DROP NOT NULL
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Re-add NOT NULL on legacy columns first (will fail if any row has NULL —
    // acceptable pre-launch since the DB is resettable).
    await queryRunner.query(`
      ALTER TABLE "token_webhook_configs"
        ALTER COLUMN "alertWebhookSecret" SET NOT NULL,
        ALTER COLUMN "billingWebhookSecret" SET NOT NULL
    `);
    await queryRunner.query(`
      ALTER TABLE "token_webhook_configs"
        DROP COLUMN IF EXISTS "alertWebhookSecretRefId",
        DROP COLUMN IF EXISTS "billingWebhookSecretRefId"
    `);
  }
}
