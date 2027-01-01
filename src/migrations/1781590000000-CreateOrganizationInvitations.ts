import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Organization invitations sent by email so org owners and admins can add
 * teammates without reading the platform user directory.
 *
 * Only a SHA-256 hex digest of each emailed token is stored. A partial unique
 * index guarantees at most one open (unaccepted, unrevoked) invitation per
 * lowercased email address in each organization.
 */
export class CreateOrganizationInvitations1781590000000 implements MigrationInterface {
  name = 'CreateOrganizationInvitations1781590000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "organization_invitations" (
      "invitationId" uuid PRIMARY KEY DEFAULT uuidv7(),
      "organizationId" uuid NOT NULL REFERENCES "organizations"("organizationId") ON DELETE CASCADE,
      "email" text NOT NULL,
      "roleId" uuid NOT NULL REFERENCES "roles"("roleId"),
      "invitedByUserId" uuid NOT NULL REFERENCES "users"("userId"),
      "tokenHash" text NOT NULL,
      "expiresAt" timestamptz NOT NULL,
      "acceptedAt" timestamptz,
      "acceptedByUserId" uuid REFERENCES "users"("userId"),
      "revokedAt" timestamptz,
      "revokedByUserId" uuid REFERENCES "users"("userId"),
      "createdDate" timestamptz NOT NULL DEFAULT now(),
      "updatedDate" timestamptz NOT NULL DEFAULT now()
    )`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_org_invitations_open_org_email"
      ON "organization_invitations" ("organizationId", LOWER("email"))
      WHERE "acceptedAt" IS NULL AND "revokedAt" IS NULL`);
    await queryRunner.query(`CREATE UNIQUE INDEX "UQ_org_invitations_token_hash"
      ON "organization_invitations" ("tokenHash")`);
    await queryRunner.query(`CREATE INDEX "IDX_org_invitations_org_created"
      ON "organization_invitations" ("organizationId", "createdDate")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_org_invitations_org_created"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_org_invitations_token_hash"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "UQ_org_invitations_open_org_email"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "organization_invitations"`);
  }
}
