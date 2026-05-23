import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Extends `permissions_permissionenum_enum` with ORG_DEPENDENCY_GRAPH_READ and
 * ORG_DEPENDENCY_GRAPH_ADMIN. Seeds the permission rows and links them to the
 * OWNER + ADMIN org roles (the precedent set by AddFlowDeletePermissionEnum
 * which linked FLOW_DELETE to every role already holding FLOW_EDIT).
 *
 * Uses rename/recreate because Postgres does not allow ALTER TYPE ADD VALUE
 * inside a transaction and the project sets migrationsTransactionMode='each'.
 */
export class AddDependencyGraphPermissionEnums1781000000001 implements MigrationInterface {
  name = 'AddDependencyGraphPermissionEnums1781000000001';

  public async up(qr: QueryRunner): Promise<void> {
    await qr.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`);
    await qr.query(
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
        'PRO_SERVICE_QUOTE_SUBMIT', 'PRO_SERVICE_QUOTE_VIEW', 'PRO_SERVICE_QUOTE_ADMIN',
        'ORG_DEPENDENCY_GRAPH_READ', 'ORG_DEPENDENCY_GRAPH_ADMIN'
      )`,
    );
    await qr.query(`ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`);
    await qr.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);

    await qr.query(
      `INSERT INTO "permissions" ("permissionENUM", "name", "description")
       VALUES
         ('ORG_DEPENDENCY_GRAPH_READ', 'Read Dependency Graph', 'View the organization-wide dependency atlas and per-resource inbound/outbound edge listings.'),
         ('ORG_DEPENDENCY_GRAPH_ADMIN', 'Administer Dependency Graph', 'Trigger reconciler runs and force-delete connector instances / secret refs that still have dependent flows.')
       ON CONFLICT ("permissionENUM") DO NOTHING`,
    );

    await qr.query(`
      INSERT INTO "role_permissions" ("roleId", "permissionId")
      SELECT r."roleId", p."permissionId"
      FROM "roles" r
      CROSS JOIN "permissions" p
      WHERE r."roleENUM" IN ('OWNER', 'ADMIN')
        AND p."permissionENUM" IN ('ORG_DEPENDENCY_GRAPH_READ', 'ORG_DEPENDENCY_GRAPH_ADMIN')
      ON CONFLICT DO NOTHING
    `);
  }

  public async down(qr: QueryRunner): Promise<void> {
    await qr.query(`DELETE FROM "role_permissions" WHERE "permissionId" IN (SELECT "permissionId" FROM "permissions" WHERE "permissionENUM" IN ('ORG_DEPENDENCY_GRAPH_READ', 'ORG_DEPENDENCY_GRAPH_ADMIN'))`);
    await qr.query(`DELETE FROM "permissions" WHERE "permissionENUM" IN ('ORG_DEPENDENCY_GRAPH_READ', 'ORG_DEPENDENCY_GRAPH_ADMIN')`);
    await qr.query(`ALTER TYPE "public"."permissions_permissionenum_enum" RENAME TO "permissions_permissionenum_enum_old"`);
    await qr.query(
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
    await qr.query(`ALTER TABLE "permissions" ALTER COLUMN "permissionENUM" TYPE "public"."permissions_permissionenum_enum" USING "permissionENUM"::"text"::"public"."permissions_permissionenum_enum"`);
    await qr.query(`DROP TYPE "public"."permissions_permissionenum_enum_old"`);
  }
}
