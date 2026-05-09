import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Extends `permissions_permissionenum_enum` to include CONNECTOR_MANAGE.
 *
 * Uses the rename/recreate pattern (same as 1778100000001) because Postgres
 * does not allow ALTER TYPE ADD VALUE inside a transaction.
 *
 * CONNECTOR_MANAGE is granted to ADMIN, OWNER, PLATFORM_ADMIN, SUPER_ADMIN
 * by RbacSeedService at boot (Phase 1b). No seed rows are written here.
 */
export class AddConnectorManagePermissionEnum1778100000004 implements MigrationInterface {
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
        'CONNECTOR_MANAGE'
      )`,
    );
    await queryRunner.query(
      `ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`,
    );
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Remove CONNECTOR_MANAGE role_permissions + permission rows before dropping the type.
    await queryRunner.query(
      `DELETE FROM "role_permissions" WHERE "permissionId" IN (SELECT "permissionId" FROM "permissions" WHERE "permissionENUM" = 'CONNECTOR_MANAGE')`,
    );
    await queryRunner.query(`DELETE FROM "permissions" WHERE "permissionENUM" = 'CONNECTOR_MANAGE'`);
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
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE'
      )`,
    );
    await queryRunner.query(
      `ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`,
    );
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);
  }
}
