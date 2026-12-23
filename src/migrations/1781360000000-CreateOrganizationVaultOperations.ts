import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * How the operations on an organization's vault that go on after their answer have
 * ended: the commit of a rotation, and a migration. Their events can be missed, and
 * a server that stops sends none (web-059-05, web-060-03). See VaultOperationService.
 */
export class CreateOrganizationVaultOperations1781360000000 implements MigrationInterface {
  name = 'CreateOrganizationVaultOperations1781360000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "organization_vault_operations" (
      "operationId" uuid PRIMARY KEY,
      "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "kind" text NOT NULL,
      "status" text NOT NULL DEFAULT 'running',
      "startedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
      "endedAt" timestamptz,
      "done" integer NOT NULL DEFAULT 0,
      "failed" integer NOT NULL DEFAULT 0,
      "total" integer NOT NULL DEFAULT 0,
      "error" jsonb
    )`);
    await queryRunner.query(`CREATE INDEX "IDX_organization_vault_operations_organizationId_startedAt" ON "organization_vault_operations" ("organizationId", "startedAt")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "organization_vault_operations"`);
  }
}
