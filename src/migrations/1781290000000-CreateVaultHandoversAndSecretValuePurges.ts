import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * What a key change of an organization vault needs to be continued by any svc
 * instance after the one that ran it has died (svc-074-03, svc-076-02,
 * svc-077-01), and the list of Vault KV paths to destroy (svc-076-03,
 * svc-077-03). See VaultHandoverService and SecretValuePurgeService.
 *
 * `secret_value_purges.organizationId` has no foreign key on purpose: a path
 * must be destroyed also after its organization is gone.
 */
export class CreateVaultHandoversAndSecretValuePurges1781290000000 implements MigrationInterface {
  name = 'CreateVaultHandoversAndSecretValuePurges1781290000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "organization_vault_handovers" (
      "organizationId" uuid PRIMARY KEY REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "toKekVersion" integer NOT NULL,
      "fromCanaryCiphertext" text NOT NULL,
      "sealedToken" text,
      "sealedFromKey" text,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "completedAt" timestamptz,
      "retiredAt" timestamptz
    )`);
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "secret_value_purges" (
      "vaultPath" text PRIMARY KEY,
      "organizationId" uuid NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_secret_value_purges_createdAt" ON "secret_value_purges" ("createdAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "secret_value_purges"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "organization_vault_handovers"`);
  }
}
