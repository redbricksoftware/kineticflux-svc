import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * One row for every organization that has, or once had, an administrator. While
 * there is none, the first owner may be named (ruling D12, svc-073-05); see
 * FirstOwnerService. The row is never removed: memberships alone cannot tell,
 * because platform staff may demote an owner, which overwrites the role.
 *
 * Organizations with an ADMIN or OWNER row, active or not, or with a vault, which
 * only an administrator can set up, have had theirs.
 */
export class CreateOrganizationFirstOwnerClaims1781250000000 implements MigrationInterface {
  name = 'CreateOrganizationFirstOwnerClaims1781250000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "organization_first_owner_claims" (
      "organizationId" uuid PRIMARY KEY REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "createdAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`INSERT INTO "organization_first_owner_claims" ("organizationId")
      SELECT m."organizationId" FROM "role_memberships" m JOIN "roles" r ON r."roleId" = m."roleId"
        WHERE m."organizationId" IS NOT NULL AND r."roleENUM" IN ('ADMIN', 'OWNER')
      UNION
      SELECT "organizationId" FROM "organization_vaults"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "organization_first_owner_claims"`);
  }
}
