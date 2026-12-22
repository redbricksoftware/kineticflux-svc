import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Runs that were in progress when their organization's vault was locked, and
 * the sealed key they may keep using until they end (ruling D14, svc-077-04).
 * One row per locked organization; deleted when those runs have ended or the
 * vault is unlocked. See VaultLockService.
 */
export class CreateOrganizationVaultRunGrants1781240000000 implements MigrationInterface {
  name = 'CreateOrganizationVaultRunGrants1781240000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "organization_vault_run_grants" (
      "organizationId" uuid PRIMARY KEY REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "flowRunIds" uuid[] NOT NULL,
      "kekVersion" integer NOT NULL,
      "sealTransitKeyName" text,
      "sealedKDerived" text,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "organization_vault_run_grants"`);
  }
}
