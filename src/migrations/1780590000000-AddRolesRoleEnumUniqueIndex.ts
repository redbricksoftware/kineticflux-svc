import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * roulette 2026-08-12-rbacseedserv-1-1 — UNIQUE index on roles."roleENUM".
 *
 * `permissions."permissionENUM"` has carried a unique index since InitialSchema
 * (IDX_8a709db0f8de7bf896ca9c587f), but its sibling `roles."roleENUM"` never did.
 * Two consequences, both real:
 *
 *   1. RbacSeedService.seedRoles() was an unguarded find-then-save. Two replicas
 *      booting concurrently both missed on the find and both INSERTed, leaving
 *      duplicate Role rows for the same enum. Every `findOne({ where: { roleENUM } })`
 *      in the codebase (SuperAdminSeedService, membership assignment, the seeder's
 *      own grant pass) then resolves to an ARBITRARY one of them, so a user can
 *      end up bound to a role row that holds no grants.
 *   2. Without the index there is no conflict target, so the seeder cannot use
 *      `INSERT … ON CONFLICT ("roleENUM")` — the primitive that makes the
 *      concurrent-boot race a no-op instead of a crash-loop.
 *
 * The index is deliberately NOT partial on "deletedDate": a soft-deleted built-in
 * role keeps occupying its slot, so the seeder's upsert RESTORES it (clears
 * deletedDate) rather than inserting a second, competing row. That is the
 * intended semantic — RbacSeedService is the source of truth for built-in roles,
 * and a live duplicate is strictly worse than a revived row. It is also not
 * partial on "roleENUM" IS NOT NULL: Postgres treats NULLs as distinct in a
 * unique index, so custom roles (roleENUM NULL, created via
 * RolesAndPermissionService.createRole) are unaffected and unlimited. Keeping the
 * index non-partial also means `ON CONFLICT ("roleENUM")` infers it without an
 * index predicate.
 *
 * Step 1 deduplicates any rows that already raced in. Keep rule, deterministic
 * and total: live rows beat soft-deleted ones, then oldest "createdDate", then
 * lowest "roleId" (uuidv7 is time-ordered, so this is a stable final tiebreak).
 * Child rows in role_permissions / role_memberships are REPOINTED onto the
 * keeper rather than cascaded away — dropping them would silently strip a user's
 * role or a role's grants. Rows that would collide with an existing keeper row
 * under UQ_role_permissions_role_permission / UQ_role_memberships_user_role_org /
 * UQ_role_memberships_user_role_platform are deleted first, since a repoint would
 * violate those constraints and the keeper already carries the same link.
 *
 * FORWARD-ONLY: down() drops the index but does NOT resurrect deduplicated rows.
 * Deleting a duplicate is not reversible, and re-creating losers would immediately
 * re-violate the index this migration exists to add.
 */
export class AddRolesRoleEnumUniqueIndex1780590000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    // Step 1a: resolve every duplicate built-in role to a single keeper.
    // A session-scoped TEMP table, explicitly dropped on both ends rather than
    // `ON COMMIT DROP`: the migration runner wraps up() in a transaction, but a
    // direct invocation (the int-spec, a manual repair) does not, and under
    // autocommit `ON COMMIT DROP` would take the table away the instant the
    // CREATE statement returned — leaving every step below querying a relation
    // that no longer exists.
    await queryRunner.query(`DROP TABLE IF EXISTS "kf_role_enum_dupes"`);
    await queryRunner.query(`
      CREATE TEMP TABLE "kf_role_enum_dupes" AS
      WITH ranked AS (
        SELECT
          "roleId",
          "roleENUM",
          ROW_NUMBER() OVER (
            PARTITION BY "roleENUM"
            ORDER BY ("deletedDate" IS NULL) DESC, "createdDate" ASC, "roleId" ASC
          ) AS rn
        FROM public.roles
        WHERE "roleENUM" IS NOT NULL
      )
      SELECT loser."roleId" AS "loserRoleId", keeper."roleId" AS "keeperRoleId"
      FROM ranked loser
      JOIN ranked keeper ON keeper."roleENUM" = loser."roleENUM" AND keeper.rn = 1
      WHERE loser.rn > 1
    `);

    // Step 1b: drop loser grants the keeper already holds, then repoint the rest.
    await queryRunner.query(`
      DELETE FROM public.role_permissions rp
      USING "kf_role_enum_dupes" d
      WHERE rp."roleId" = d."loserRoleId"
        AND EXISTS (
          SELECT 1 FROM public.role_permissions keep
          WHERE keep."roleId" = d."keeperRoleId" AND keep."permissionId" = rp."permissionId"
        )
    `);
    await queryRunner.query(`
      UPDATE public.role_permissions rp
      SET "roleId" = d."keeperRoleId"
      FROM "kf_role_enum_dupes" d
      WHERE rp."roleId" = d."loserRoleId"
    `);

    // Step 1c: same for memberships. `IS NOT DISTINCT FROM` on "organizationId"
    // is load-bearing — the platform-level rows carry NULL there, and `=` would
    // never match them (so a duplicate platform membership would survive the
    // delete and then violate UQ_role_memberships_user_role_platform on repoint).
    await queryRunner.query(`
      /* @cross-org: RBAC dedup — a built-in role's memberships span every org (and the platform-level NULL org) */
      DELETE FROM public.role_memberships rm
      USING "kf_role_enum_dupes" d
      WHERE rm."roleId" = d."loserRoleId"
        AND EXISTS (
          SELECT 1 FROM public.role_memberships keep
          WHERE keep."roleId" = d."keeperRoleId"
            AND keep."userId" = rm."userId"
            AND keep."organizationId" IS NOT DISTINCT FROM rm."organizationId"
        )
    `);
    await queryRunner.query(`
      /* @cross-org: RBAC dedup — a built-in role's memberships span every org (and the platform-level NULL org) */
      UPDATE public.role_memberships rm
      SET "roleId" = d."keeperRoleId"
      FROM "kf_role_enum_dupes" d
      WHERE rm."roleId" = d."loserRoleId"
    `);

    // Step 1d: the losers are now childless.
    await queryRunner.query(`
      DELETE FROM public.roles r
      USING "kf_role_enum_dupes" d
      WHERE r."roleId" = d."loserRoleId"
    `);

    await queryRunner.query(`DROP TABLE IF EXISTS "kf_role_enum_dupes"`);

    // Step 2: the constraint itself.
    await queryRunner.query(`CREATE UNIQUE INDEX IF NOT EXISTS "UQ_roles_roleENUM" ON public.roles ("roleENUM")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS public."UQ_roles_roleENUM"`);
  }
}
