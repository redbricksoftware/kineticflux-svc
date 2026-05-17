import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phase 4 Wedge — Connectors Settings Redesign (HTTP Request migration).
 *
 * Loosens the implicit "1 vendor → 1 authType" rule by adding two columns:
 *
 * 1. `connectors.allowedAuthTypes text[] NOT NULL` — the catalog row now
 *    advertises a set of allowed auth schemes. Backfilled to a single-element
 *    array of the existing `authType` for every existing vendor so behavior
 *    is unchanged. The new `generic_http` connector (seeded at app bootstrap)
 *    carries the full set [NONE, BEARER, BASIC, API_KEY, OAUTH2_CLIENT_CREDENTIALS].
 *
 * 2. `connector_instances.authType "public"."connectors_authtype_enum" NULL` —
 *    the configured instance can now declare which of the catalog's
 *    allowedAuthTypes it uses. NULL = inherit from `connector.authType`
 *    (back-compat; every existing instance reads as NULL after this migration).
 *    The resolver reads `instance.authType ?? instance.connector.authType`.
 *
 * Spec: docs/superpowers/specs/2026-05-17-connectors-phase-4-http-request-design.md §2.1
 *
 * Idempotency: guarded with IF NOT EXISTS / IF EXISTS so re-running is safe.
 */
export class AddMultiAuthColumnsToConnectors1779800000002 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // Add allowedAuthTypes with an empty-array default so the column can be
    // created NOT NULL without breaking the existing rows; backfill from
    // authType in a single UPDATE; then drop the default so future inserts
    // must declare the column explicitly (catches accidentally-empty seeds).
    await queryRunner.query(
      `ALTER TABLE "connectors" ADD COLUMN IF NOT EXISTS "allowedAuthTypes" text[] NOT NULL DEFAULT '{}'`,
    );
    await queryRunner.query(
      `UPDATE "connectors" SET "allowedAuthTypes" = ARRAY["authType"::text]::text[] WHERE "allowedAuthTypes" = '{}'`,
    );
    await queryRunner.query(
      `ALTER TABLE "connectors" ALTER COLUMN "allowedAuthTypes" DROP DEFAULT`,
    );

    // Per-instance authType is nullable. NULL means "inherit from
    // connector.authType" — the back-compat path for every existing row.
    await queryRunner.query(
      `ALTER TABLE "connector_instances" ADD COLUMN IF NOT EXISTS "authType" "public"."connectors_authtype_enum" NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "connector_instances" DROP COLUMN IF EXISTS "authType"`);
    await queryRunner.query(`ALTER TABLE "connectors" DROP COLUMN IF EXISTS "allowedAuthTypes"`);
  }
}
