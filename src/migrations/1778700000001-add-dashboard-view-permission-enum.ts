import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Extends `permissions_permissionenum_enum` to include DASHBOARD_VIEW and
 * seeds the matching `permissions` row.
 *
 * Uses the rename/recreate pattern (same as 1777838522388, 1778100000001,
 * 1778100000004) because Postgres does not allow ALTER TYPE ADD VALUE inside
 * a transaction. The role-grant for DASHBOARD_VIEW happens at boot via
 * `RbacSeedService` (granted to every role that already grants RUN_VIEW —
 * MEMBER and above per spec §4).
 */
export class AddDashboardViewPermissionEnum1778700000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'FLOW_PUBLISH',
        'MEMBERSHIP_MANAGE', 'SECRET_MANAGE',
        'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE',
        'CATEGORY_MANAGE',
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE',
        'CONNECTOR_MANAGE',
        'DASHBOARD_VIEW'
      )`,
    );
    await queryRunner.query(
      `ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`,
    );
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);

    // Seed the permissions row so role grants can FK to it on first boot.
    // RbacSeedService idempotently re-seeds at every boot, but keeping this
    // here matches the pattern used for CONNECTOR_MANAGE deployments where
    // the seed needed to land before the first authenticated request.
    await queryRunner.query(
      `INSERT INTO "permissions" ("permissionENUM", "name", "description")
       VALUES ('DASHBOARD_VIEW', 'View Dashboard', 'View the integration dashboard (KPI strip, throughput, connector health, recent alerts, top flows).')
       ON CONFLICT ("permissionENUM") DO NOTHING`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "role_permissions" WHERE "permissionId" IN (SELECT "permissionId" FROM "permissions" WHERE "permissionENUM" = 'DASHBOARD_VIEW')`,
    );
    await queryRunner.query(`DELETE FROM "permissions" WHERE "permissionENUM" = 'DASHBOARD_VIEW'`);
    await queryRunner.query(
      `ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'FLOW_PUBLISH',
        'MEMBERSHIP_MANAGE', 'SECRET_MANAGE',
        'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE',
        'CATEGORY_MANAGE',
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE',
        'CONNECTOR_MANAGE'
      )`,
    );
    await queryRunner.query(
      `ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`,
    );
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);
  }
}
