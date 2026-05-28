import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Add the `CK_secret_refs_phase2_envelope` CHECK constraint that pairs with the
 * `@Check` decorator Foundation added to the SecretRef entity (shared-dto
 * secretRef.entity.ts). A PHASE2 (fully envelope-encrypted) ref MUST carry both
 * the wrapped DEK and the KEK version it was wrapped under; a PHASE2 row with
 * either NULL is a corrupt/unrewrappable secret and must be rejected at the DB
 * level, not just trusted to application code.
 *
 * prod-review-2026-05-28.md HIGH: "[shared-dto] SecretRef permits PHASE2 with
 * NULL wrappedDek/kekVersion — no CHECK constraint".
 *
 * The constraint is added with NOT VALID then VALIDATEd as a separate step so
 * that, on a table with live PHASE2 rows, the validating scan does not hold the
 * stronger ACCESS EXCLUSIVE lock for its full duration — VALIDATE CONSTRAINT
 * takes only a SHARE UPDATE EXCLUSIVE lock. The constraint is enforced for new
 * INSERT/UPDATEs immediately on ADD; VALIDATE only back-checks existing rows.
 */
export class AddSecretRefPhase2Check1782400000000 implements MigrationInterface {
  name = 'AddSecretRefPhase2Check1782400000000';

  async up(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "secret_refs" ADD CONSTRAINT "CK_secret_refs_phase2_envelope" CHECK ("migrationState" != 'PHASE2' OR ("wrappedDek" IS NOT NULL AND "kekVersion" IS NOT NULL)) NOT VALID`);
    await qr.query(`ALTER TABLE "secret_refs" VALIDATE CONSTRAINT "CK_secret_refs_phase2_envelope"`);
  }

  async down(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TABLE "secret_refs" DROP CONSTRAINT IF EXISTS "CK_secret_refs_phase2_envelope"`);
  }
}
