import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * H3 — case-insensitive email uniqueness (2026-06-02).
 *
 * Two users must not be able to register Jane@acme.com and jane@acme.com as
 * separate accounts (duplicate-account / login-confusion vector). Enforced by
 * replacing the plain unique index `UQ_users_emailOrUserName` (on the raw
 * column) with a FUNCTIONAL unique index on LOWER("emailOrUserName").
 *
 * citext was evaluated and rejected. citext makes `=` case-insensitive with
 * zero app changes, BUT:
 *   - gin_trgm_ops is not defined for citext, so the platform free-text search
 *     index `idx_users_email_trgm` could not be built on the column directly;
 *   - an index on (("emailOrUserName")::text) gin_trgm_ops is NOT matched by the
 *     platform search predicate `"emailOrUserName" % $1` (verified via EXPLAIN
 *     on PG18 — the `%` lands in a Filter, not an Index Cond), leaving that trgm
 *     index dead weight.
 * The functional-LOWER() unique keeps the raw `varchar` column (so the existing
 * trgm index keeps serving platform free-text search) AND additionally backs the
 * `LOWER("emailOrUserName") = LOWER($1)` exact lookups (login, signup precheck,
 * platform emailExact) with an Index Scan — strictly better on every axis.
 *
 * The login + signup lookups were updated to query LOWER(emailOrUserName) so the
 * planner uses this index (see user.service.findActiveByEmail /
 * adminUser.service.create). Pre-launch: if the DB already holds a case-collision
 * pair, CREATE UNIQUE INDEX fails loudly — that is the intended signal to dedupe.
 */
export class CaseInsensitiveEmailUnique1780235868000 implements MigrationInterface {
  name = 'CaseInsensitiveEmailUnique1780235868000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."UQ_users_emailOrUserName"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_users_emailOrUserName" ON "public"."users" (LOWER("emailOrUserName"))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."UQ_users_emailOrUserName"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "UQ_users_emailOrUserName" ON "public"."users" ("emailOrUserName")`,
    );
  }
}
