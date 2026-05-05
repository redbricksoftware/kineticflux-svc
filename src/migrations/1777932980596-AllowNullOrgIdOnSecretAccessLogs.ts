import { MigrationInterface, QueryRunner } from 'typeorm';

export class AllowNullOrgIdOnSecretAccessLogs1777932980596 implements MigrationInterface {
  name = 'AllowNullOrgIdOnSecretAccessLogs1777932980596';

  // Platform-level vault operations (e.g. writing the Assist platform API key)
  // have no owning organization. Allow NULL on SecretAccessLogs.organizationId
  // so those operations can still be audited.
  async up(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "SecretAccessLogs" ALTER COLUMN "organizationId" DROP NOT NULL`);
  }

  async down(qr: QueryRunner): Promise<void> {
    await qr.query(`UPDATE "SecretAccessLogs" SET "organizationId" = (SELECT "organizationId" FROM "Organizations" LIMIT 1) WHERE "organizationId" IS NULL`);
    await qr.query(`ALTER TABLE "SecretAccessLogs" ALTER COLUMN "organizationId" SET NOT NULL`);
  }
}
