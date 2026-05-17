import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Extends `permissions_permissionenum_enum` to include PLATFORM_IMPERSONATE
 * and seeds the matching `permissions` row. The role-grant for
 * PLATFORM_IMPERSONATE happens at boot via `RbacSeedService` (granted to
 * PLATFORM_ADMIN; SUPER_ADMIN gets it automatically via the wildcard rule).
 *
 * Uses the established rename/recreate pattern (cf.
 * 1778700000001-add-dashboard-view-permission-enum.ts) — Postgres does not
 * permit ALTER TYPE ADD VALUE inside a transaction, and the project sets
 * migrationsTransactionMode='each'.
 */
export class AddPlatformImpersonatePermissionEnum1780300000004 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`);
    await queryRunner.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN', 'PLATFORM_IMPERSONATE',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'FLOW_PUBLISH',
        'MEMBERSHIP_MANAGE', 'SECRET_MANAGE',
        'MANAGE_ORG_VAULT', 'VIEW_ORG_VAULT_STATUS',
        'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE',
        'CATEGORY_MANAGE',
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE',
        'CONNECTOR_MANAGE',
        'DASHBOARD_VIEW',
        'PRO_SERVICE_QUOTE_SUBMIT', 'PRO_SERVICE_QUOTE_VIEW', 'PRO_SERVICE_QUOTE_ADMIN'
      )`,
    );
    await queryRunner.query(`ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`);
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);

    await queryRunner.query(
      `INSERT INTO "permissions" ("permissionENUM", "name", "description")
       VALUES ('PLATFORM_IMPERSONATE', 'Impersonate Org User', 'Start a time-boxed impersonation session and view the product as another user in their org. Subset of PLATFORM_ADMIN. Writes during impersonation still require per-action elevation.')
       ON CONFLICT ("permissionENUM") DO NOTHING`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "role_permissions" WHERE "permissionId" IN (SELECT "permissionId" FROM "permissions" WHERE "permissionENUM" = 'PLATFORM_IMPERSONATE')`);
    await queryRunner.query(`DELETE FROM "permissions" WHERE "permissionENUM" = 'PLATFORM_IMPERSONATE'`);
    await queryRunner.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`);
    await queryRunner.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'FLOW_PUBLISH',
        'MEMBERSHIP_MANAGE', 'SECRET_MANAGE',
        'MANAGE_ORG_VAULT', 'VIEW_ORG_VAULT_STATUS',
        'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE',
        'CATEGORY_MANAGE',
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE',
        'CONNECTOR_MANAGE',
        'DASHBOARD_VIEW',
        'PRO_SERVICE_QUOTE_SUBMIT', 'PRO_SERVICE_QUOTE_VIEW', 'PRO_SERVICE_QUOTE_ADMIN'
      )`,
    );
    await queryRunner.query(`ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`);
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);
  }
}
