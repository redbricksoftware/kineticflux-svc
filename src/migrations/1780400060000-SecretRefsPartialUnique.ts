import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Convert `UQ_secret_refs_org_name` from a table-wide unique constraint into
 * a partial unique index that only applies to active rows.
 *
 * Soft-deleted SecretRefs (isActive = false) are retained for audit. The
 * credential-rotation flow creates a new active ref before flipping the
 * old one inactive — under the original constraint that INSERT collided on
 * `(organizationId, name)`. The partial index matches the intended semantic:
 * an org may have only ONE *active* ref with a given name.
 */
export class SecretRefsPartialUnique1780400060000 implements MigrationInterface {
  name = 'SecretRefsPartialUnique1780400060000';

  async up(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "secret_refs" DROP CONSTRAINT "UQ_secret_refs_org_name"`);
    await qr.query(
      `CREATE UNIQUE INDEX "UQ_secret_refs_org_name" ON "secret_refs" ("organizationId", "name") WHERE "isActive" = true`,
    );
  }

  async down(qr: QueryRunner): Promise<void> {
    await qr.query(`DROP INDEX "UQ_secret_refs_org_name"`);
    await qr.query(
      `ALTER TABLE "secret_refs" ADD CONSTRAINT "UQ_secret_refs_org_name" UNIQUE ("organizationId", "name")`,
    );
  }
}
