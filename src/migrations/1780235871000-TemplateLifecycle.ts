import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * N3 (templates) — consolidate lifecycle onto a status enum + the deletedDate
 * convention (2026-06-03).
 *
 * templates carried TWO bespoke nullable timestamps: `archivedAt` (archive) and
 * `deletedAt` (soft-delete). This collapses both onto the conventions:
 *
 *   - archive  → a first-class `status` enum (ACTIVE | ARCHIVED). A timestamp is
 *     the wrong type for a two-state lifecycle flag — nothing read the archive
 *     *instant* (svc + web only branched on archivedAt's truthiness), and an enum
 *     models the state directly and extends cleanly if more states ever appear.
 *   - soft-delete → `deletedDate` (@DeleteDateColumn, standalone — templates keeps
 *     its bespoke createdAt/updatedAt audit columns, an intentional pre-convention
 *     exception per N4). TypeORM then auto-filters `WHERE deletedDate IS NULL` on
 *     find()/findOne(), matching every other soft-deleted table.
 *
 * The old plain btree on `archivedAt` (IDX_9df45dc58fbd3879ee3919343d) supported
 * the catalog's `archivedAt IS NULL` default filter. Its replacement is a PARTIAL
 * index over exactly the rows the catalog returns — active, non-deleted — keyed on
 * `name` (the catalog's ORDER BY): far smaller and a closer fit than the old index.
 *
 * Existing archived/soft-deleted rows are preserved (archivedAt → status='ARCHIVED',
 * deletedAt → deletedDate). The exact archive *instant* is intentionally dropped —
 * it was never surfaced; the down migration backfills archivedAt with now() for the
 * archived subset (lossy, rehearsal-only — pre-launch DBs are resettable).
 */
export class TemplateLifecycle1780235871000 implements MigrationInterface {
  name = 'TemplateLifecycle1780235871000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // ── archivedAt → status enum ──
    // CREATE TYPE has no IF NOT EXISTS form; guard via pg_type lookup so the
    // migration is synchronize-/re-run-safe (squashed-baseline invariant).
    await queryRunner.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'templates_status_enum') THEN CREATE TYPE "public"."templates_status_enum" AS ENUM ('ACTIVE', 'ARCHIVED'); END IF; END $$;`);
    await queryRunner.query(`ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "status" "public"."templates_status_enum" NOT NULL DEFAULT 'ACTIVE'`);
    await queryRunner.query(`UPDATE "templates" SET "status" = 'ARCHIVED' WHERE "archivedAt" IS NOT NULL`);
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_9df45dc58fbd3879ee3919343d"`);
    await queryRunner.query(`ALTER TABLE "templates" DROP COLUMN IF EXISTS "archivedAt"`);

    // ── deletedAt → deletedDate (@DeleteDateColumn) ──
    await queryRunner.query(`ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "deletedDate" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`UPDATE "templates" SET "deletedDate" = "deletedAt" WHERE "deletedAt" IS NOT NULL`);
    await queryRunner.query(`ALTER TABLE "templates" DROP COLUMN IF EXISTS "deletedAt"`);

    // ── catalog index: active, non-deleted, ordered by name ──
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_templates_active_name" ON "templates" ("name") WHERE "deletedDate" IS NULL AND "status" = 'ACTIVE'::"public"."templates_status_enum"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_templates_active_name"`);

    // ── status enum → archivedAt (instant is lossy — best-effort now()) ──
    await queryRunner.query(`ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`UPDATE "templates" SET "archivedAt" = now() WHERE "status" = 'ARCHIVED'::"public"."templates_status_enum"`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_9df45dc58fbd3879ee3919343d" ON "templates" ("archivedAt")`);
    await queryRunner.query(`ALTER TABLE "templates" DROP COLUMN IF EXISTS "status"`);
    await queryRunner.query(`DROP TYPE IF EXISTS "public"."templates_status_enum"`);

    // ── deletedDate → deletedAt ──
    await queryRunner.query(`ALTER TABLE "templates" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`UPDATE "templates" SET "deletedAt" = "deletedDate" WHERE "deletedDate" IS NOT NULL`);
    await queryRunner.query(`ALTER TABLE "templates" DROP COLUMN IF EXISTS "deletedDate"`);
  }
}
