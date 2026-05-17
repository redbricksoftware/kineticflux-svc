import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 7 Wedge B — Connectors Settings Redesign (Gmail + Gdrive migration
 * to ConnectorInstance + cloud-giant category foundation).
 *
 * Three enum additions on Postgres-side to mirror shared-dto:
 *   connectors_authtype_enum   ← 'GOOGLE_OAUTH2'   (Gmail + Gdrive resolver target)
 *   connectors_category_enum   ← 'GOOGLE'          (cross-cut Google vendor family)
 *   connectors_category_enum   ← 'MICROSOFT'       (cross-cut MS vendor family)
 *   connectors_category_enum   ← 'AMAZON'          (cross-cut Amazon vendor family)
 *
 * Plus one seed INSERT for the unified `google` connector row (one OAuth
 * surface covers every Google product per spec §5 Phase 7), and two UPDATEs
 * re-categorizing existing rows into the new cloud-giant buckets:
 *   - s3.category          STORAGE → AMAZON
 *   - azure-blob.category  STORAGE → MICROSOFT
 *
 * The `static vendor` values for s3 + azure-blob components do NOT change —
 * categories are catalog-browse groupings; vendors are credential-shape
 * contracts. Microsoft + Amazon stay per-product (azure-blob, s3, future
 * azure-graph, aws-ses, etc.) because their cred shapes diverge per service;
 * Google consolidates because one OAuth surface covers Gmail+Drive+future GCS.
 *
 * Idempotency:
 *   - ALTER TYPE … ADD VALUE IF NOT EXISTS is natively idempotent (PG 9.6+).
 *   - The seed INSERT is guarded by NOT EXISTS on `vendor='google'`.
 *   - The UPDATEs are conditional on the current category value, so re-running
 *     after a manual revert is a no-op.
 *
 * Transaction = false: Postgres requires `ALTER TYPE … ADD VALUE` to commit
 * before the new value can be referenced in a subsequent statement of the
 * same transaction. The seed INSERT below references the new GOOGLE category
 * AND the new GOOGLE_OAUTH2 authType, so the migration must NOT be wrapped
 * in a single transaction. Disabling the wrapper makes each statement
 * auto-commit, which is the documented workaround for this PG limitation.
 *
 * Down: Postgres has no `ALTER TYPE … DROP VALUE`; rollback requires
 * dropping+recreating the enum type. Only safe on a fresh dev DB. See
 * 1779700000000 for the same pattern + rationale.
 *
 * Spec: docs/superpowers/specs/2026-05-16-connectors-settings-redesign.md §5 Phase 7
 */
export class AddGoogleConnectorAndCloudGiantCategories1780200000000 implements MigrationInterface {
  // See header: ALTER TYPE … ADD VALUE must commit before subsequent
  // statements can reference the new value. Auto-commit per statement.
  public transaction = false as const;

  public async up(queryRunner: QueryRunner): Promise<void> {
    // 1. Enum additions — each auto-commits because transaction=false.
    await queryRunner.query(`ALTER TYPE "public"."connectors_authtype_enum" ADD VALUE IF NOT EXISTS 'GOOGLE_OAUTH2'`);
    await queryRunner.query(`ALTER TYPE "public"."connectors_category_enum" ADD VALUE IF NOT EXISTS 'GOOGLE'`);
    await queryRunner.query(`ALTER TYPE "public"."connectors_category_enum" ADD VALUE IF NOT EXISTS 'MICROSOFT'`);
    await queryRunner.query(`ALTER TYPE "public"."connectors_category_enum" ADD VALUE IF NOT EXISTS 'AMAZON'`);

    // 2. Seed unified `google` connector (idempotent — guarded by NOT EXISTS).
    //    One OAuth instance authorizes the user against every Google product;
    //    per-product components (Gmail, Gdrive, future Sheets/Calendar/GCS)
    //    all declare static vendor = 'google' so they share the picker.
    //    allowedAuthTypes is text[] (not the enum array) by prior migration
    //    convention — see 1779800000002-AddMultiAuthColumnsToConnectors.
    await queryRunner.query(`
      INSERT INTO "connectors" ("vendor", "displayName", "category", "icon", "authType", "allowedAuthTypes", "status", "docsUrl", "deprecationNote")
      SELECT 'google', 'Google', 'GOOGLE', 'google-logo', 'GOOGLE_OAUTH2', ARRAY['GOOGLE_OAUTH2']::text[], 'GA', 'https://developers.google.com/identity/protocols/oauth2', NULL
      WHERE NOT EXISTS (SELECT 1 FROM "connectors" WHERE "vendor" = 'google')
    `);

    // 3. Re-categorize s3 and azure-blob under their cloud-giant buckets.
    //    Conditional on current category so re-running this migration after
    //    a manual revert (or a fresh seed) doesn't flap rows. Component
    //    `static vendor` values are unchanged — only the catalog grouping moves.
    await queryRunner.query(`
      UPDATE "connectors" SET "category" = 'AMAZON' WHERE "vendor" = 's3' AND "category" = 'STORAGE'
    `);
    await queryRunner.query(`
      UPDATE "connectors" SET "category" = 'MICROSOFT' WHERE "vendor" = 'azure-blob' AND "category" = 'STORAGE'
    `);
  }

  public async down(_queryRunner: QueryRunner): Promise<void> {
    // Postgres does not support `ALTER TYPE … DROP VALUE`. Rollback would
    // require dropping + recreating the enum types, then rebuilding every
    // dependent column. Only safe on a fresh dev DB.
    // See: https://www.postgresql.org/docs/current/sql-altertype.html
  }
}
