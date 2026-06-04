import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * N3 (flows) — consolidate soft-delete onto StandardFields.deletedDate
 * (2026-06-03).
 *
 * flows carried a bespoke `deletedAt` column alongside the embedded
 * StandardFields.deletedDate (a @DeleteDateColumn that was always NULL because
 * the code used deletedAt). This collapses to the single convention: soft-delete
 * is deletedDate, so TypeORM's softDelete()/restore() + automatic
 * `WHERE deletedDate IS NULL` filtering apply. `deletedByUserId` is kept (the
 * convention has no deleter identity).
 *
 * Existing soft-deletes are preserved (deletedAt → deletedDate). The two indexes
 * that referenced deletedAt are repointed to deletedDate:
 *   - idx_flows_org_created_active — partial active-list index (WHERE … IS NULL),
 *     which the auto-filtered find() list query uses.
 *   - IDX_flows_deletedAt (plain btree) → IDX_flows_deletedDate, now a PARTIAL
 *     index WHERE deletedDate IS NOT NULL, sized for the show-deleted queries
 *     (retention purge + platform deleted-flows list) that scan only the
 *     soft-deleted subset.
 *
 * Pre-launch: DBs are resettable, but the data copy keeps any existing
 * soft-deleted flows correct. The svc query layer was updated to rely on the
 * auto-filter (find) / add .withDeleted() on the show-deleted paths.
 */
export class FlowSoftDeleteToDeletedDate1780235870000 implements MigrationInterface {
  name = 'FlowSoftDeleteToDeletedDate1780235870000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "flows" SET "deletedDate" = "deletedAt" WHERE "deletedAt" IS NOT NULL`);
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_flows_deletedAt"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_flows_org_created_active"`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_flows_org_created_active" ON "flows" ("organizationId", "createdDate") WHERE "deletedDate" IS NULL`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_flows_deletedDate" ON "flows" ("deletedDate") WHERE "deletedDate" IS NOT NULL`);
    await queryRunner.query(`ALTER TABLE "flows" DROP COLUMN IF EXISTS "deletedAt"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flows" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`UPDATE "flows" SET "deletedAt" = "deletedDate" WHERE "deletedDate" IS NOT NULL`);
    await queryRunner.query(`UPDATE "flows" SET "deletedDate" = NULL WHERE "deletedDate" IS NOT NULL`);
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_flows_deletedDate"`);
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."idx_flows_org_created_active"`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "idx_flows_org_created_active" ON "flows" ("organizationId", "createdDate") WHERE "deletedAt" IS NULL`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_flows_deletedAt" ON "flows" ("deletedAt")`);
  }
}
