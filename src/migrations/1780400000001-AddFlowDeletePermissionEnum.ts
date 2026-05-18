import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Extends `permissions_permissionenum_enum` to include FLOW_DELETE and seeds
 * the matching `permissions` row plus `role_permissions` links.
 *
 * Uses the rename/recreate pattern (cf. 1780300000004, 1778700000001) because
 * Postgres does not allow ALTER TYPE ADD VALUE inside a transaction and the
 * project sets migrationsTransactionMode='each'.
 *
 * FLOW_DELETE is granted to every role that already has FLOW_EDIT (OWNER,
 * ADMIN, EDITOR) — matches the TEMPLATE_DELETE precedent. See spec
 * docs/superpowers/specs/2026-05-18-flow-soft-delete-design.md §2.
 */
export class AddFlowDeletePermissionEnum1780400000001 implements MigrationInterface {
  name = 'AddFlowDeletePermissionEnum1780400000001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`);
    await queryRunner.query(
      `CREATE TYPE "public"."permissions_permissionenum_enum" AS ENUM(
        'SUPER_ADMIN_SUPER_ADMIN', 'PLATFORM_ADMIN', 'PLATFORM_IMPERSONATE',
        'ORGANIZATION_READ', 'ORGANIZATION_UPDATE', 'ORGANIZATION_DELETE',
        'FLOW_READ', 'FLOW_EDIT', 'FLOW_EXECUTE', 'FLOW_PUBLISH', 'FLOW_DELETE',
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
       VALUES ('FLOW_DELETE', 'Delete Flow', 'Soft-delete a flow and all its versions. Separate from FLOW_EDIT to allow stripping delete rights from editors without affecting editing.')
       ON CONFLICT ("permissionENUM") DO NOTHING`,
    );

    // Link FLOW_DELETE to every role that already has FLOW_EDIT.
    await queryRunner.query(`
      INSERT INTO "role_permissions" ("roleId", "permissionId")
      SELECT rp."roleId", p_new."permissionId"
      FROM "role_permissions" rp
      JOIN "permissions" p_edit ON p_edit."permissionId" = rp."permissionId" AND p_edit."permissionENUM" = 'FLOW_EDIT'
      JOIN "permissions" p_new ON p_new."permissionENUM" = 'FLOW_DELETE'
      ON CONFLICT DO NOTHING
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DELETE FROM "role_permissions" WHERE "permissionId" IN (SELECT "permissionId" FROM "permissions" WHERE "permissionENUM" = 'FLOW_DELETE')`);
    await queryRunner.query(`DELETE FROM "permissions" WHERE "permissionENUM" = 'FLOW_DELETE'`);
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
  }
}
