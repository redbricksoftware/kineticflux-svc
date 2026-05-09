import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Track A's `flowVersionsAndDraftPublished` migration added the FLOW_PUBLISH
 * value to the TypeScript PermissionENUM and the RBAC seed list, but did not
 * extend the Postgres `permissions_permissionenum_enum` type. App bootstrap
 * crashes in `RbacSeedService.seedPermissions` because the seed query selects
 * by enum value and Postgres rejects 'FLOW_PUBLISH' as not in the type.
 *
 * Following the existing rename/recreate pattern (see
 * 1777838522388-template-management-foundation.ts) — Postgres 9 didn't allow
 * ALTER TYPE ADD VALUE inside a transaction, and the codebase uses this dance
 * everywhere it grows the enum.
 */
export class AddFlowPublishPermissionEnum1778100000001 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`);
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
    await queryRunner.query(`ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`);
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Drop any FLOW_PUBLISH rows first — old enum cannot represent them.
    await queryRunner.query(`DELETE FROM "role_permissions" WHERE "permissionId" IN (SELECT "permissionId" FROM "permissions" WHERE "permissionENUM" = 'FLOW_PUBLISH')`);
    await queryRunner.query(`DELETE FROM "permissions" WHERE "permissionENUM" = 'FLOW_PUBLISH'`);
    await queryRunner.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`);
    await queryRunner.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE',
        'MEMBERSHIP_MANAGE', 'SECRET_MANAGE',
        'TEMPLATE_CREATE_PLATFORM', 'TEMPLATE_CREATE_ORG', 'TEMPLATE_EDIT', 'TEMPLATE_DELETE',
        'CATEGORY_MANAGE',
        'ASSIST_PLATFORM_CONFIGURE', 'ASSIST_ORG_CONFIGURE'
      )`,
    );
    await queryRunner.query(`ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`);
    await queryRunner.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);
  }
}
